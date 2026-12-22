import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "@tims/db";
import { checkPassword, normaliseUsername, DEFAULT_TENANT_ID } from "@tims/domain";
import { DB } from "./tokens";
import { AppError, parse } from "./errors";
import { AuditService } from "./audit.service";
import { hashPassword, hashRecoveryCode, newRecoveryCode } from "./passwords";
import { Public, type AuthedRequest } from "./auth/guard";
import { SessionService } from "./auth/session";
import { publicUser, setSessionCookie } from "./auth/auth.controller";

const SetupBody = z.object({
  language: z.enum(["en", "ta"]).default("en"),
  company: z.object({ name: z.string().trim().min(1).max(200), address: z.string().trim().max(500).optional() }),
  admin: z.object({ username: z.string().max(64), displayName: z.string().trim().min(1).max(100), password: z.string().max(200) }),
});

/** First run: there is no default password. The first person to finish setup becomes the Admin. */
@Controller("setup")
export class SetupController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Public() @Get("status")
  async status() {
    const [r] = await this.db.execute<{ users: number; company: string | null }>(sql`
      SELECT (SELECT count(*)::int FROM app_user) AS users, (SELECT name FROM company ORDER BY created_at LIMIT 1) AS company`).then((x) => x.rows);
    return { needsSetup: r!.users === 0, companyName: r!.company };
  }

  @Public() @Post() @HttpCode(201)
  async setup(@Body() body: unknown, @Req() req: AuthedRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const b = parse(SetupBody, body);
    const username = normaliseUsername(b.admin.username);
    if (!username) throw new AppError("validation_failed", 400, [{ field: "admin.username", problem: "invalid_username" }]);
    const problem = checkPassword(b.admin.password, username);
    if (problem) throw new AppError(`password_${problem}`, 400, [{ field: "admin.password", problem }]);

    const recoveryCode = newRecoveryCode();
    const [passwordHash, codeHash] = await Promise.all([hashPassword(b.admin.password), hashRecoveryCode(recoveryCode)]);
    const adminId = await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(7315004002)`); // two windows cannot both run setup
      const [{ n }] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM app_user`)).rows as [{ n: number }];
      if (n > 0) throw new AppError("setup_already_done", 409);
      await tx.insert(schema.company).values({ tenantId: DEFAULT_TENANT_ID, name: b.company.name, address: b.company.address ?? null });
      const [u] = await tx.insert(schema.appUser).values({
        tenantId: DEFAULT_TENANT_ID, username, displayName: b.admin.displayName, role: "admin", salaryAccess: true,
        passwordHash, language: b.language,
      }).returning({ id: schema.appUser.id });
      await tx.insert(schema.recoveryCode).values({ userId: u!.id, codeHash });
      await this.audit.record("setup.completed", { id: u!.id, username }, { type: "user", id: u!.id }, {}, tx);
      return u!.id;
    });
    const token = await this.sessions.create(adminId, req.headers["user-agent"]);
    setSessionCookie(reply, token);
    const me = await this.sessions.resolve(token);
    // Shown once. Only its hash is stored.
    return { user: publicUser(me!), recoveryCode };
  }
}
