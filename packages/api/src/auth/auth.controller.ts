import { Body, Controller, Get, HttpCode, Inject, Post, Put, Req, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "@tims/db";
import { checkPassword, lockedUntilAfterFailure, normaliseUsername, DEFAULT_TENANT_ID, LOCKOUT } from "@tims/domain";
import { DB } from "../tokens";
import { AppError, parse } from "../errors";
import { AuditService } from "../audit.service";
import { dummyHash, hashPassword, hashRecoveryCode, newRecoveryCode, verifyPassword, verifyRecoveryCode } from "../passwords";
import { AllowDuringPasswordChange, CurrentUser, Public, type AuthedRequest } from "./guard";
import { SESSION_COOKIE, SessionService, type SessionUser } from "./session";

const LoginBody = z.object({ username: z.string().max(64), password: z.string().max(200) });
const ChangeBody = z.object({ currentPassword: z.string().max(200), newPassword: z.string().max(200) });
const RecoverBody = z.object({ username: z.string().max(64), recoveryCode: z.string().max(64), newPassword: z.string().max(200) });
const LanguageBody = z.object({ language: z.enum(["en", "ta"]) });

export function setSessionCookie(reply: FastifyReply, token: string) {
  // Session cookie (no Max-Age): the server enforces idle and absolute expiry.
  reply.setCookie(SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "strict", secure: false });
}

export function publicUser(u: SessionUser) {
  const { tokenHash: _t, ...rest } = u;
  return rest;
}

@Controller("auth")
export class AuthController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Public() @Post("login") @HttpCode(200)
  async login(@Body() body: unknown, @Req() req: AuthedRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const b = parse(LoginBody, body);
    const username = normaliseUsername(b.username);
    const now = new Date();
    const user = username
      ? (await this.db.select().from(schema.appUser)
          .where(and(eq(schema.appUser.tenantId, DEFAULT_TENANT_ID), eq(schema.appUser.username, username))).limit(1))[0]
      : undefined;
    if (!user) {
      await verifyPassword(b.password, await dummyHash()); // same time as a real check
      await this.audit.record("login.failed", { id: null, username: username ?? null }, undefined, { reason: "unknown_user" });
      throw new AppError("wrong_username_or_password", 401);
    }
    if (user.lockedUntil && user.lockedUntil > now) {
      throw new AppError("account_locked", 423, { until: user.lockedUntil.toISOString() });
    }
    if (user.lockedUntil && user.lockedUntil <= now) {
      await this.db.update(schema.appUser).set({ failedLogins: 0, lockedUntil: null }).where(eq(schema.appUser.id, user.id));
    }
    if (!(await verifyPassword(b.password, user.passwordHash))) {
      await this.registerFailure(user.id, user.username, now);
      throw new AppError("wrong_username_or_password", 401);
    }
    if (user.disabledAt) {
      await this.audit.record("login.failed", { id: user.id, username: user.username }, undefined, { reason: "disabled" });
      throw new AppError("account_disabled", 403);
    }
    await this.db.update(schema.appUser).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: now }).where(eq(schema.appUser.id, user.id));
    const token = await this.sessions.create(user.id, req.headers["user-agent"]);
    setSessionCookie(reply, token);
    await this.audit.record("login.success", { id: user.id, username: user.username });
    const me = await this.sessions.resolve(token);
    return { user: publicUser(me!) };
  }

  private async registerFailure(userId: string, username: string, now: Date) {
    const [r] = await this.db.update(schema.appUser)
      .set({ failedLogins: sql`${schema.appUser.failedLogins} + 1` })
      .where(eq(schema.appUser.id, userId)).returning({ failed: schema.appUser.failedLogins });
    const until = lockedUntilAfterFailure(r!.failed, now);
    if (until) {
      await this.db.update(schema.appUser).set({ lockedUntil: until }).where(eq(schema.appUser.id, userId));
      await this.audit.record("login.locked", { id: userId, username }, undefined, { minutes: LOCKOUT.lockMinutes });
    } else {
      await this.audit.record("login.failed", { id: userId, username }, undefined, { reason: "wrong_password", attempt: r!.failed });
    }
  }

  @AllowDuringPasswordChange() @Post("logout") @HttpCode(200)
  async logout(@CurrentUser() me: SessionUser, @Res({ passthrough: true }) reply: FastifyReply) {
    await this.sessions.destroy(me.tokenHash);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    await this.audit.record("logout", me);
    return { ok: true };
  }

  @AllowDuringPasswordChange() @Get("me")
  me(@CurrentUser() me: SessionUser) {
    return { user: publicUser(me) };
  }

  @AllowDuringPasswordChange() @Post("password") @HttpCode(200)
  async changePassword(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(ChangeBody, body);
    const [u] = await this.db.select().from(schema.appUser).where(eq(schema.appUser.id, me.id));
    if (!u || !(await verifyPassword(b.currentPassword, u.passwordHash))) throw new AppError("wrong_current_password", 400);
    const problem = checkPassword(b.newPassword, me.username);
    if (problem) throw new AppError(`password_${problem}`, 400);
    if (await verifyPassword(b.newPassword, u.passwordHash)) throw new AppError("password_same_as_old", 400);
    await this.db.update(schema.appUser).set({ passwordHash: await hashPassword(b.newPassword), mustChangePassword: false, updatedAt: new Date() })
      .where(eq(schema.appUser.id, me.id));
    await this.sessions.destroyAllFor(me.id, me.tokenHash);
    await this.audit.record("password.changed", me, { type: "user", id: me.id });
    return { ok: true };
  }

  @AllowDuringPasswordChange() @Put("me/language")
  async setLanguage(@CurrentUser() me: SessionUser, @Body() body: unknown) {
    const b = parse(LanguageBody, body);
    await this.db.update(schema.appUser).set({ language: b.language }).where(eq(schema.appUser.id, me.id));
    return { ok: true };
  }

  /** Offline password reset with the one-time recovery code given at setup. Issues a new code. */
  @Public() @Post("recover") @HttpCode(200)
  async recover(@Body() body: unknown, @Req() req: AuthedRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const b = parse(RecoverBody, body);
    const username = normaliseUsername(b.username);
    const now = new Date();
    const user = username ? (await this.db.select().from(schema.appUser)
      .where(and(eq(schema.appUser.tenantId, DEFAULT_TENANT_ID), eq(schema.appUser.username, username))).limit(1))[0] : undefined;
    const code = user ? (await this.db.select().from(schema.recoveryCode)
      .where(and(eq(schema.recoveryCode.userId, user.id), isNull(schema.recoveryCode.usedAt))).limit(1))[0] : undefined;
    if (user?.lockedUntil && user.lockedUntil > now) throw new AppError("account_locked", 423, { until: user.lockedUntil.toISOString() });
    const ok = code ? await verifyRecoveryCode(b.recoveryCode, code.codeHash) : (await verifyPassword(b.recoveryCode, await dummyHash()), false);
    if (!user || !code || !ok) {
      if (user) await this.registerFailure(user.id, user.username, now);
      throw new AppError("wrong_username_or_recovery_code", 401);
    }
    if (user.disabledAt) throw new AppError("account_disabled", 403);
    const problem = checkPassword(b.newPassword, user.username);
    if (problem) throw new AppError(`password_${problem}`, 400);

    const fresh = newRecoveryCode();
    const [passwordHash, codeHash] = await Promise.all([hashPassword(b.newPassword), hashRecoveryCode(fresh)]);
    await this.db.transaction(async (tx) => {
      await tx.update(schema.recoveryCode).set({ usedAt: now }).where(eq(schema.recoveryCode.id, code.id));
      await tx.insert(schema.recoveryCode).values({ userId: user.id, codeHash });
      await tx.update(schema.appUser).set({ passwordHash, mustChangePassword: false, failedLogins: 0, lockedUntil: null, updatedAt: now })
        .where(eq(schema.appUser.id, user.id));
      await this.audit.record("password.recovered", { id: user.id, username: user.username }, { type: "user", id: user.id }, {}, tx);
    });
    await this.sessions.destroyAllFor(user.id);
    const token = await this.sessions.create(user.id, req.headers["user-agent"]);
    setSessionCookie(reply, token);
    const me = await this.sessions.resolve(token);
    return { user: publicUser(me!), newRecoveryCode: fresh };
  }
}
