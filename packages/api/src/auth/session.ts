import { Inject, Injectable } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { and, eq, lt, or, sql } from "drizzle-orm";
import { schema, type Db } from "@tims/db";
import { permissionsFor, sessionExpired, SESSION, type Permission, type Role } from "@tims/domain";
import { DB } from "../tokens";
import { sha256 } from "../passwords";

export const SESSION_COOKIE = "tims_sid";

export interface SessionUser {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  salaryAccess: boolean;
  language: "en" | "ta";
  mustChangePassword: boolean;
  permissions: Permission[];
  tokenHash: string;
}

@Injectable()
export class SessionService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Returns the cookie token. Only its hash is stored. */
  async create(userId: string, userAgent: string | undefined): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    await this.db.insert(schema.userSession).values({ tokenHash: sha256(token), userId, userAgent: userAgent?.slice(0, 200) ?? null });
    return token;
  }

  async resolve(token: string | undefined, now = new Date()): Promise<SessionUser | null> {
    if (!token || token.length > 100) return null;
    const tokenHash = sha256(token);
    const rows = await this.db.select({ s: schema.userSession, u: schema.appUser })
      .from(schema.userSession).innerJoin(schema.appUser, eq(schema.appUser.id, schema.userSession.userId))
      .where(eq(schema.userSession.tokenHash, tokenHash)).limit(1);
    const row = rows[0];
    if (!row) return null;
    if (row.u.disabledAt || sessionExpired(row.s.createdAt, row.s.lastSeenAt, now)) {
      await this.db.delete(schema.userSession).where(eq(schema.userSession.tokenHash, tokenHash));
      return null;
    }
    // sliding idle timeout; write at most once a minute
    if (now.getTime() - row.s.lastSeenAt.getTime() > 60_000) {
      await this.db.update(schema.userSession).set({ lastSeenAt: now }).where(eq(schema.userSession.tokenHash, tokenHash));
    }
    const u = row.u;
    return {
      id: u.id, username: u.username, displayName: u.displayName, role: u.role, salaryAccess: u.salaryAccess,
      language: u.language, mustChangePassword: u.mustChangePassword,
      permissions: [...permissionsFor(u.role, u.salaryAccess)], tokenHash,
    };
  }

  async destroy(tokenHash: string) {
    await this.db.delete(schema.userSession).where(eq(schema.userSession.tokenHash, tokenHash));
  }

  /** Sign a user out everywhere, optionally keeping the current session. */
  async destroyAllFor(userId: string, keepTokenHash?: string) {
    await this.db.delete(schema.userSession).where(and(eq(schema.userSession.userId, userId),
      keepTokenHash ? sql`${schema.userSession.tokenHash} <> ${keepTokenHash}` : undefined));
  }

  async purgeExpired(now = new Date()) {
    const idle = new Date(now.getTime() - SESSION.idleMinutes * 60_000);
    const old = new Date(now.getTime() - SESSION.absoluteHours * 3_600_000);
    await this.db.delete(schema.userSession).where(or(lt(schema.userSession.lastSeenAt, idle), lt(schema.userSession.createdAt, old)));
  }
}
