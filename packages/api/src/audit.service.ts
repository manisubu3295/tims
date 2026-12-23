import { Inject, Injectable } from "@nestjs/common";
import { schema, type Db } from "@tims/db";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { DB } from "./tokens";
import type { PoolClient } from "pg";

export type AuditAction =
  | "login.success" | "login.failed" | "login.locked" | "logout" | "password.changed" | "password.recovered"
  | "setup.completed" | "user.created" | "user.updated" | "user.disabled" | "user.enabled" | "user.password_reset"
  | "recovery_code.regenerated" | "settings.changed"
  | "source.created" | "source.renamed" | "source.reading_changed" | "machine.updated" | "import.completed" | "upload.discarded"
  | "employee.created" | "employee.updated" | "employee.imported" | "company.changed" | "enrolment.linked" | "enrolment.unlinked"
  | "machine.complete_set" | "shift.created" | "shift.updated" | "shift.assigned" | "shift.assignment_ended" | "rules.changed"
  | "holiday.added" | "holiday.removed" | "leave_type.created" | "leave_type.updated" | "pay_group.created" | "pay_group.updated"
  | "settings.confirmed" | "settings.unconfirmed" | "attendance.corrected" | "attendance.correction_withdrawn" | "attendance.ot_approved"
  | "attendance.bulk_corrected" | "attendance.bulk_withdrawn" | "roster.changed" | "leave.adjusted"
  | "backup.settings_changed" | "backup.made" | "backup.restored" | "support.exported"
  | "leave.entered" | "leave.removed" | "period.locked" | "period.reopened"
  | "salary.run_created" | "salary.run_approved" | "salary.run_reopened" | "salary.run_discarded" | "salary.weekly_ot"
  | "salary.one_off_added" | "salary.one_off_removed" | "salary.pieces_entered" | "salary.advance_skip" | "salary.paid" | "salary.unpaid"
  | "salary.field_added" | "salary.component_saved" | "salary.structure_saved" | "salary.employee_set" | "salary.layout_saved" | "salary.advance_added" | "salary.advance_changed";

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

/** The same audit entry written inside a raw SQL transaction (imports), so it commits or rolls back with the work. */
export async function auditSql(q: Pick<PoolClient, "query">, action: AuditAction, who: Actor, entity: { type: string; id: string } | null,
                               detail: Record<string, unknown> = {}): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (tenant_id, action, user_id, username, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [DEFAULT_TENANT_ID, action, who.id, who.username, entity?.type ?? null, entity?.id ?? null, JSON.stringify(detail)]);
}
