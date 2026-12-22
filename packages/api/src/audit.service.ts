import { Inject, Injectable } from "@nestjs/common";
import { schema, type Db } from "@tims/db";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { DB } from "./tokens";

export type AuditAction =
  | "login.success" | "login.failed" | "login.locked" | "logout" | "password.changed" | "password.recovered"
  | "setup.completed" | "user.created" | "user.updated" | "user.disabled" | "user.enabled" | "user.password_reset"
  | "recovery_code.regenerated" | "settings.changed";

export interface Actor { id: string | null; username: string | null }

/** Append-only audit log. Never put passwords, codes or personal data in `detail`. */
@Injectable()
export class AuditService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async record(action: AuditAction, who: Actor, entity?: { type: string; id: string },
               detail: Record<string, unknown> = {}, tx?: Db): Promise<void> {
    await (tx ?? this.db).insert(schema.auditLog).values({
      tenantId: DEFAULT_TENANT_ID, action, userId: who.id, username: who.username,
      entity: entity?.type ?? null, entityId: entity?.id ?? null, detail,
    });
  }
}
