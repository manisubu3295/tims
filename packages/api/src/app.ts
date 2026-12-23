import "reflect-metadata";
import { Controller, Get, Inject, Module, type DynamicModule } from "@nestjs/common";
import { APP_FILTER, APP_GUARD, NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";
import { DbModule } from "./db.module";
import { PG_POOL } from "./tokens";
import { ErrorFilter } from "./errors";
import { AuditService } from "./audit.service";
import { AuthGuard, Public } from "./auth/guard";
import { SessionService } from "./auth/session";
import { AuthController } from "./auth/auth.controller";
import { SetupController } from "./setup.controller";
import { AuditController, UsersController } from "./users.controller";
import { UPLOAD_DIR } from "./tokens";
import { UploadsService } from "./punches/uploads.service";
import { UploadsController } from "./punches/uploads.controller";
import { ImportsController, MachinesController, SourcesController } from "./punches/machines.controller";
import { EmployeesController, EnrolmentsController, PunchesController } from "./punches/employees.controller";
import { tmpdir } from "node:os";
import { EmployeeImportController } from "./punches/employee-import.controller";
import { BACKUP, BackupService, type BackupOptions } from "./backup/backup.service";
import { BackupController } from "./backup/backup.controller";
import { ReaderController } from "./reader/reader.controller";
import { TimesheetService } from "./timesheet/timesheet.service";
import { CorrectionsController, LeaveController, PeriodsController, TimesheetController } from "./timesheet/timesheet.controller";
import { RosterController } from "./timesheet/roster.controller";
import { TimesheetSettingsController } from "./timesheet/settings.controller";
import { ReportsController } from "./timesheet/reports.controller";
import { SalaryService } from "./salary/salary.service";
import { SalaryRunsController } from "./salary/runs.controller";
import { SalarySummaryController } from "./salary/summary.controller";
import { SalarySetupController } from "./salary/setup.controller";

export const API_PREFIX = "api/v1";
export const VERSION: string = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version;

@Controller("health")
class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  @Public() @Get()
  async health() {
    let db = "ok";
    try { await this.pool.query("SELECT 1"); } catch { db = "unavailable"; }
    return { ok: db === "ok", version: VERSION, db };
  }
}

@Module({})
class AppModule {
  static with(pool: Pool, uploadDir: string, backup: BackupOptions | undefined): DynamicModule {
    return {
      module: AppModule,
      imports: [DbModule.forPool(pool)],
      controllers: [HealthController, AuthController, SetupController, UsersController, AuditController,
        UploadsController, ReaderController, SourcesController, MachinesController, ImportsController, EmployeeImportController, EmployeesController, EnrolmentsController, PunchesController,
        TimesheetController, CorrectionsController, LeaveController, PeriodsController, RosterController, TimesheetSettingsController, ReportsController,
        SalarySummaryController, SalaryRunsController, SalarySetupController, ...(backup ? [BackupController] : [])],
      providers: [
        AuditService, SessionService, UploadsService, TimesheetService, SalaryService,
        ...(backup ? [BackupService, { provide: BACKUP, useValue: backup }] : []),
        { provide: UPLOAD_DIR, useValue: uploadDir },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    };
  }
}

export interface CreateAppOptions { pool: Pool; webDir: string | null; port: number; quiet?: boolean; dataDir?: string; backup?: BackupOptions }

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export async function createApp(o: CreateAppOptions): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({ bodyLimit: 1024 * 1024, trustProxy: false });
  const uploadDir = join(o.dataDir ?? join(tmpdir(), "tims-data"), "uploads");
  const app = await NestFactory.create<NestFastifyApplication>(AppModule.with(o.pool, uploadDir, o.backup), adapter,
    { logger: o.quiet ? false : ["error", "warn"] });
  app.setGlobalPrefix(API_PREFIX);
  const f = app.getHttpAdapter().getInstance();
  await f.register(fastifyCookie);
  // Uploaded files arrive as a raw stream; the upload service writes them to disk with its own size limit.
  f.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));

  // Only answer requests addressed to this PC (blocks DNS-rebinding from web pages).
  const allowedHosts = new Set([`127.0.0.1:${o.port}`, `localhost:${o.port}`, `[::1]:${o.port}`]);
  f.addHook("onRequest", async (req, reply) => {
    if (o.port !== 0 && !allowedHosts.has(String(req.headers.host))) {
      return reply.status(421).send({ error: { code: "wrong_host" } });
    }
    // Cross-site request protection: state-changing API calls must carry our header,
    // which a page on another site cannot add without a CORS pre-flight (and CORS is off).
    if (req.url.startsWith(`/${API_PREFIX}/`) && !SAFE_METHODS.has(req.method) && req.headers["x-tims-request"] !== "1") {
      return reply.status(403).send({ error: { code: "missing_request_header" } });
    }
  });
  f.addHook("onSend", async (req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (req.url.startsWith(`/${API_PREFIX}/`)) reply.header("Cache-Control", "no-store");
    return payload;
  });

  // The web interface: static files, with index.html for client-side routes.
  if (o.webDir && existsSync(join(o.webDir, "index.html"))) {
    await f.register(fastifyStatic, { root: o.webDir, prefix: "/", wildcard: false, index: ["index.html"] });
    // Static files are registered as exact routes (wildcard: false), so this catch-all only sees the rest.
    f.get("/*", (req, reply) => {
      const path = req.url.split("?")[0]!;
      if (path.startsWith(`/${API_PREFIX}`) || /\.[a-z0-9]+$/i.test(path)) {
        return reply.status(404).send({ error: { code: "not_found" } });
      }
      return reply.type("text/html").header("Cache-Control", "no-cache").sendFile("index.html");
    });
  }
  await app.init();
  return app;
}
