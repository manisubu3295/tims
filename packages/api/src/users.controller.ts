import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "@tims/db";
import { normaliseUsername, salaryAccessAllowed, DEFAULT_TENANT_ID, ROLES } from "@tims/domain";
import { DB } from "./tokens";
import { AppError, parse } from "./errors";
import { AuditService } from "./audit.service";
import { hashPassword, hashRecoveryCode, newRecoveryCode, temporaryPassword, verifyPassword } from "./passwords";
import { CurrentUser, Needs } from "./auth/guard";
import { SessionService, type SessionUser } from "./auth/session";

const CreateBody = z.object({
  username: z.string().max(64),
  displayName: z.string().trim().min(1).max(100),
  role: z.enum(ROLES),
  salaryAccess: z.boolean().default(false),
});
const UpdateBody = z.object({
  displayName: z.string().trim().min(1).max(100).optional(),
  role: z.enum(ROLES).optional(),
  salaryAccess: z.boolean().optional(),
  disabled: z.boolean().optional(),
}).refine((v) => Object.keys(v).length > 0, { message: "nothing to change" });
const IdParam = z.uuid();
const PasswordBody = z.object({ password: z.string().max(200) });

const columns = {
  id: schema.appUser.id, username: schema.appUser.username, displayName: schema.appUser.displayName,
  role: schema.appUser.role, salaryAccess: schema.appUser.salaryAccess, language: schema.appUser.language,
  mustChangePassword: schema.appUser.mustChangePassword, disabledAt: schema.appUser.disabledAt,
  lockedUntil: schema.appUser.lockedUntil, lastLoginAt: schema.appUser.lastLoginAt, createdAt: schema.appUser.createdAt,
};

@Controller("users")
export class UsersController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  @Get() @Needs("users.manage")
  async list() {
    const users = await this.db.select(columns).from(schema.appUser)
      .where(eq(schema.appUser.tenantId, DEFAULT_TENANT_ID)).orderBy(asc(schema.appUser.disabledAt), asc(schema.appUser.username));
    return { users };
  }

  /** Admin adds a user. The server makes a temporary password, shown once; the user must change it at first sign-in. */
  @Post() @Needs("users.manage") @HttpCode(201)
  async create(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(CreateBody, body);
    const username = normaliseUsername(b.username);
    if (!username) throw new AppError("validation_failed", 400, [{ field: "username", problem: "invalid_username" }]);
    const salaryAccess = b.role === "admin" ? true : salaryAccessAllowed(b.role) && b.salaryAccess;
    const exists = await this.db.select({ id: schema.appUser.id }).from(schema.appUser)
      .where(and(eq(schema.appUser.tenantId, DEFAULT_TENANT_ID), eq(schema.appUser.username, username))).limit(1);
    if (exists.length) throw new AppError("username_taken", 409, [{ field: "username", problem: "taken" }]);
    const temp = temporaryPassword();
    const [u] = await this.db.insert(schema.appUser).values({
      tenantId: DEFAULT_TENANT_ID, username, displayName: b.displayName, role: b.role, salaryAccess,
      passwordHash: await hashPassword(temp), mustChangePassword: true,
    }).returning(columns);
    await this.audit.record("user.created", me, { type: "user", id: u!.id }, { username, role: b.role, salaryAccess });
    return { user: u, temporaryPassword: temp };
  }

  @Patch(":id") @Needs("users.manage")
  async update(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(IdParam, idRaw);
    const b = parse(UpdateBody, body);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(7315004003)`); // serialise "last admin" checks
      const [u] = await tx.select().from(schema.appUser).where(eq(schema.appUser.id, id)).limit(1);
      if (!u) throw new AppError("not_found", 404);
      if (u.id === me.id && (b.role !== undefined && b.role !== u.role)) throw new AppError("cannot_change_own_role", 400);
      if (u.id === me.id && b.disabled) throw new AppError("cannot_disable_self", 400);

      const role = b.role ?? u.role;
      const disabled = b.disabled ?? !!u.disabledAt;
      if (u.role === "admin" && !u.disabledAt && (role !== "admin" || disabled)) {
        const [{ n }] = (await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM app_user
          WHERE role = 'admin' AND disabled_at IS NULL AND id <> ${u.id}`)).rows as [{ n: number }];
        if (n === 0) throw new AppError("last_admin", 400);
      }
      let salaryAccess = b.salaryAccess ?? u.salaryAccess;
      if (role === "admin") salaryAccess = true;
      if (!salaryAccessAllowed(role)) salaryAccess = false;

      const [after] = await tx.update(schema.appUser).set({
        displayName: b.displayName ?? u.displayName, role, salaryAccess,
        disabledAt: disabled ? (u.disabledAt ?? new Date()) : null, updatedAt: new Date(),
      }).where(eq(schema.appUser.id, id)).returning(columns);

      const changes: Record<string, unknown> = {};
      if (role !== u.role) changes.role = { from: u.role, to: role };
      if (salaryAccess !== u.salaryAccess) changes.salaryAccess = { from: u.salaryAccess, to: salaryAccess };
      if (b.displayName && b.displayName !== u.displayName) changes.displayName = true;
      if (disabled !== !!u.disabledAt) await this.audit.record(disabled ? "user.disabled" : "user.enabled", me, { type: "user", id }, {}, tx);
      if (Object.keys(changes).length) await this.audit.record("user.updated", me, { type: "user", id }, changes, tx);
      if (disabled || role !== u.role || salaryAccess !== u.salaryAccess) await this.sessions.destroyAllFor(id); // re-sign-in picks up new rights
      return { user: after };
    });
  }

  @Post(":id/reset-password") @Needs("users.manage") @HttpCode(200)
  async resetPassword(@CurrentUser() me: SessionUser, @Param("id") idRaw: string) {
    const id = parse(IdParam, idRaw);
    if (id === me.id) throw new AppError("use_change_password", 400);
    const temp = temporaryPassword();
    const r = await this.db.update(schema.appUser).set({
      passwordHash: await hashPassword(temp), mustChangePassword: true, failedLogins: 0, lockedUntil: null, updatedAt: new Date(),
    }).where(eq(schema.appUser.id, id)).returning({ id: schema.appUser.id });
    if (!r.length) throw new AppError("not_found", 404);
    await this.sessions.destroyAllFor(id);
    await this.audit.record("user.password_reset", me, { type: "user", id });
    return { temporaryPassword: temp };
  }

  /** Admin makes a new recovery code (old one stops working). Needs the Admin's password. */
  @Post("me/recovery-code") @Needs("users.manage") @HttpCode(200)
  async regenerateRecoveryCode(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(PasswordBody, body);
    const [u] = await this.db.select().from(schema.appUser).where(eq(schema.appUser.id, me.id));
    if (!u || !(await verifyPassword(b.password, u.passwordHash))) throw new AppError("wrong_current_password", 400);
    const code = newRecoveryCode();
    const codeHash = await hashRecoveryCode(code);
    await this.db.transaction(async (tx) => {
      await tx.update(schema.recoveryCode).set({ usedAt: new Date() })
        .where(and(eq(schema.recoveryCode.userId, me.id), isNull(schema.recoveryCode.usedAt)));
      await tx.insert(schema.recoveryCode).values({ userId: me.id, codeHash });
      await this.audit.record("recovery_code.regenerated", me, { type: "user", id: me.id }, {}, tx);
    });
    return { recoveryCode: code };
  }
}

@Controller("audit")
export class AuditController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get() @Needs("audit.view")
  async list(@Query("page") pageRaw?: string, @Query("pageSize") sizeRaw?: string) {
    const page = Math.max(1, Number(pageRaw) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(sizeRaw) || 50));
    const rows = await this.db.select().from(schema.auditLog)
      .where(eq(schema.auditLog.tenantId, DEFAULT_TENANT_ID))
      .orderBy(desc(schema.auditLog.at), desc(schema.auditLog.id)).limit(pageSize + 1).offset((page - 1) * pageSize);
    return { items: rows.slice(0, pageSize), page, pageSize, hasMore: rows.length > pageSize };
  }
}
