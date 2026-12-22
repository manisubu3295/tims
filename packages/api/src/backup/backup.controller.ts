import { Body, Controller, Get, HttpCode, Inject, Post, Put, Req, Res } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import type { Pool } from "pg";
import { z } from "zod";
import { PASSWORD_MAX, PASSWORD_MIN } from "@tims/domain";
import { AppError, parse } from "../errors";
import { auditSql } from "../audit.service";
import { CurrentUser, Needs, Public } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { PG_POOL } from "../tokens";
import { BACKUP, BackupService, type BackupOptions } from "./backup.service";
import { supportText } from "./support";

const Settings = z.object({
  hour: z.number().int().min(0).max(23),
  password: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX).optional(),
  second: z.object({ path: z.string().trim().min(3).max(400), user: z.string().max(200).nullish(), password: z.string().max(200).optional() }).nullable(),
});
const Restore = z.object({ file: z.string().max(200), password: z.string().min(1).max(200).optional() });
const stream = (req: FastifyRequest): Readable => {
  if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) throw new AppError("validation_failed", 415, [{ field: "file", problem: "octet_stream_required" }]);
  return req.body as Readable;
};

@Controller("backup")
export class BackupController {
  constructor(@Inject(BackupService) private readonly backups: BackupService, @Inject(PG_POOL) private readonly pool: Pool, @Inject(BACKUP) private readonly o: BackupOptions) {}

  @Get() @Needs("backup.manage")
  overview() { return this.backups.overview(); }

  /** For Home: only what is wrong, nothing about where backups are. */
  @Get("warnings")
  warnings() { return { warnings: this.backups.warnings() }; }

  @Put("settings") @Needs("backup.manage")
  async settings(@CurrentUser() me: SessionUser, @Body() body: unknown) { await this.backups.configure(parse(Settings, body), me); return this.backups.overview(); }

  @Post("run") @Needs("backup.manage") @HttpCode(200)
  async run(@CurrentUser() me: SessionUser) { await this.backups.run("manual", me); return this.backups.overview(); }

  @Post("upload") @Needs("backup.manage") @HttpCode(201)
  async upload(@Req() req: FastifyRequest) { return { file: await this.backups.receive(stream(req)) }; }

  @Post("restore") @Needs("backup.manage") @HttpCode(202)
  async restore(@CurrentUser() me: SessionUser, @Body() body: unknown) { const b = parse(Restore, body); await this.backups.restore(b.file, b.password, me); return this.backups.restoreState(); }

  /** Open to everyone on this PC: during a restore nobody can be signed in. It tells only how far the restore is. */
  @Public() @Get("restore")
  progress() { return this.backups.restoreState(); }

  @Get("support-file") @Needs("backup.manage")
  async support(@CurrentUser() me: SessionUser, @Res({ passthrough: true }) reply: FastifyReply) {
    const text = await supportText(this.pool, this.o, this.backups.warnings());
    await auditSql(this.pool, "support.exported", me, null);
    reply.header("Content-Type", "text/plain; charset=utf-8").header("Content-Disposition", 'attachment; filename="TIMS-support.txt"');
    return text;
  }

  // ---------- a new PC: before anyone has set TIMS up ----------

  private async empty() {
    if ((await this.pool.query("SELECT 1 FROM app_user LIMIT 1")).rowCount) throw new AppError("setup_already_done", 409);
  }
  @Public() @Post("first/upload") @HttpCode(201)
  async firstUpload(@Req() req: FastifyRequest) { await this.empty(); return { file: await this.backups.receive(stream(req)) }; }

  @Public() @Post("first/restore") @HttpCode(202)
  async firstRestore(@Body() body: unknown) {
    await this.empty();
    const b = parse(Restore, body);
    await this.backups.restore(b.file, b.password, { id: null, username: null });
    return this.backups.restoreState();
  }
}
