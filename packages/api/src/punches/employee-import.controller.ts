import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import type { Readable } from "node:stream";
import { z } from "zod";
import { guessDateOrder, parseDatePart } from "@tims/connectors";
import { DEFAULT_TENANT_ID } from "@tims/domain";
import { PG_POOL } from "../tokens";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { IMPORT_LOCK } from "./pipeline";
import { UploadsService } from "./uploads.service";

const FIELDS = ["code", "name", "department", "site", "payGroup", "joinedOn", "leftOn"] as const;
type FieldName = (typeof FIELDS)[number];
const MAX = { code: 40, name: 120, department: 80, site: 80, payGroup: 60, joinedOn: 40, leftOn: 40 } as const;
/** How the columns are usually called, in English and in this program's Tamil. Checked in this order, each column once. */
const HEADS: [FieldName, RegExp][] = [
  ["code", /^(employee|emp|staff|worker)?[\s_.-]*(code|id|no|number)\.?$|பணியாளர் குறியீடு|குறியீடு/i],
  ["leftOn", /(left|leaving|resign|exit|relieving|last working)|விலகிய/i],
  ["joinedOn", /(join|doj|start date|appointment)|சேர்ந்த/i],
  ["payGroup", /pay\s*group|சம்பளக் குழு/i],
  ["department", /dep(artmen)?t|section|துறை/i],
  ["site", /site|branch|location|unit|இடம்|கிளை/i],
  ["name", /name|பெயர்/i],
];
const Col = z.number().int().min(0).max(500).nullable();
const PlanBody = z.object({
  container: z.string().max(200).optional(),
  headerRow: z.number().int().min(-1).max(50),
  columns: z.object({ code: z.number().int().min(0).max(500), name: Col, department: Col, site: Col, payGroup: Col, joinedOn: Col, leftOn: Col }),
  dateOrder: z.enum(["DMY", "MDY", "YMD"]),
});
type Problem = { row: number; code: string; problem: "no_code" | "repeated" | "bad_date" | "left_before_joined" | "unknown_pay_group" | "too_long"; value: string };
interface Existing { id: string; code: string; name: string; department: string | null; site: string | null; payGroup: string | null; joinedOn: string | null; leftOn: string | null; status: string }
interface Change { row: number; code: string; existing: Existing | null; values: Partial<Record<FieldName, string>>; changed: FieldName[] }

/** Employees from Excel or CSV: add new ones and update the rest by employee code. An empty cell never clears what TIMS knows. */
@Controller("employees")
export class EmployeeImportController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Inject(UploadsService) private readonly uploads: UploadsService) {}

  /** The whole list, for filling in with Excel and bringing back. */
  @Get("export") @Needs("employees.manage")
  async export() { return { employees: [...(await this.existing(this.pool)).values()].map(({ id: _, ...e }) => e) }; }

  /** Body: the file itself. Answers with the columns found and a guess at what each one is. */
  @Post("import") @Needs("employees.manage") @HttpCode(201)
  async open(@CurrentUser() me: SessionUser, @Req() req: FastifyRequest) {
    if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) throw new AppError("validation_failed", 415, [{ field: "file", problem: "octet_stream_required" }]);
    let name = "file";
    try { name = decodeURIComponent(String(req.headers["x-file-name"] ?? "file")); } catch { /* keep default */ }
    const u = await this.uploads.store(me, req.body as Readable, name);
    try { return { id: u.id, fileName: u.file_name, ...(await this.look(me, u.id)) }; }
    catch (e) { await this.uploads.discard(me, u.id).catch(() => {}); throw e; }          // unreadable: nothing is kept
  }

  /** The same file, another sheet. */
  @Post("import/:id/sheet") @Needs("employees.manage") @HttpCode(200)
  sheet(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    return this.look(me, parse(z.uuid(), id), parse(z.object({ container: z.string().max(200) }), body).container);
  }

  /** What would change. Changes nothing. */
  @Post("import/:id/check") @Needs("employees.manage") @HttpCode(200)
  async check(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    const p = await this.plan(this.pool, me, parse(z.uuid(), id), body);
    const add = p.changes.filter((c) => !c.existing), update = p.changes.filter((c) => c.existing);
    return { add: add.length, update: update.length, same: p.same, problemCount: p.problems.length, problems: p.problems.slice(0, 100),
      sample: [...add.slice(0, 25), ...update.slice(0, 25)].map((c) => ({ row: c.row, code: c.code, isNew: !c.existing,
        changes: c.changed.map((f) => ({ field: f, from: c.existing?.[f] ?? null, to: c.values[f]! })) })) };
  }

  /** Rows with a problem are left out; all the others are saved together or not at all. */
  @Post("import/:id/apply") @Needs("employees.manage") @HttpCode(200)
  async apply(@CurrentUser() me: SessionUser, @Param("id") idRaw: string, @Body() body: unknown) {
    const id = parse(z.uuid(), idRaw), c = await this.pool.connect();
    let result: { added: number; updated: number; leftOut: number };
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock($1)", [IMPORT_LOCK]);                   // punch imports create employees too
      const p = await this.plan(c, me, id, body), groups = await this.groups(c);
      let added = 0;
      for (const x of p.changes) {
        const v = x.values, group = v.payGroup ? groups.get(v.payGroup.toLowerCase())!.id : null;
        const args = [v.name ?? null, v.department ?? null, v.site ?? null, group, v.joinedOn ?? null, v.leftOn ?? null];
        if (x.existing) await c.query(
          `UPDATE employee SET name = coalesce($2, name), department = coalesce($3, department), site = coalesce($4, site), pay_group_id = coalesce($5, pay_group_id),
                  joined_on = coalesce($6::date, joined_on), left_on = coalesce($7::date, left_on), status = CASE WHEN $7::date IS NULL THEN status ELSE 'left' END, edited_at = now()
            WHERE id = $1`, [x.existing.id, ...args]);
        else {
          await c.query(
            `INSERT INTO employee (tenant_id, code, name, department, site, pay_group_id, joined_on, left_on, status, edited_at)
             VALUES ($1, $2, coalesce($3, ''), $4, $5, $6, $7::date, $8::date, CASE WHEN $8::date IS NULL THEN 'active' ELSE 'left' END, now())`, [DEFAULT_TENANT_ID, x.code, ...args]);
          added++;
        }
      }
      result = { added, updated: p.changes.length - added, leftOut: p.problems.length };
      await auditSql(c, "employee.imported", me, null, result);
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    await this.uploads.discard(me, id).catch(() => {});                                    // done with the file; the daily clean-up catches the rest
    return result;
  }

  private async look(me: SessionUser, id: string, container?: string) {
    const t = await this.uploads.table(me, id, container), width = Math.max(0, ...t.rows.slice(0, 200).map((r) => r.length));
    // a title may stand above the headings: take the first row that names the code column and at least one other
    const guess = (row: string[]) => {
      const cols: Record<FieldName, number | null> = { code: null, name: null, department: null, site: null, payGroup: null, joinedOn: null, leftOn: null }, used = new Set<number>();
      for (const [f, re] of HEADS) { const i = row.findIndex((h, n) => !used.has(n) && re.test(h.trim())); if (i >= 0) { cols[f] = i; used.add(i); } }
      return cols;
    };
    const headerRow = t.rows.slice(0, 15).findIndex((r) => { const g = guess(r); return g.code !== null && Object.values(g).filter((x) => x !== null).length >= 2; });
    const columns = guess(headerRow >= 0 ? t.rows[headerRow]! : []), data = t.rows.slice(headerRow + 1);
    const dates = [columns.joinedOn, columns.leftOn].filter((x): x is number => x !== null).flatMap((i) => data.slice(0, 500).map((r) => r[i] ?? "").filter(Boolean));
    return { containers: t.containers, container: t.container, width, headerRow, columns, dateOrder: guessDateOrder(dates), rows: t.rows.slice(0, 20), total: data.length };
  }

  private async groups(q: Pick<PoolClient, "query">) {
    return new Map((await q.query("SELECT id, name FROM pay_group WHERE tenant_id = $1", [DEFAULT_TENANT_ID])).rows.map((g) => [String(g.name).trim().toLowerCase(), { id: g.id as string, name: g.name as string }]));
  }

  private async existing(q: Pick<PoolClient, "query">): Promise<Map<string, Existing>> {
    const r = await q.query<Existing>(
      `SELECT e.id, btrim(e.code) code, e.name, e.department, e.site, coalesce(g.name, d.name) "payGroup", to_char(e.joined_on, 'YYYY-MM-DD') "joinedOn", to_char(e.left_on, 'YYYY-MM-DD') "leftOn", e.status
         FROM employee e LEFT JOIN pay_group g ON g.id = e.pay_group_id LEFT JOIN pay_group d ON d.tenant_id = e.tenant_id AND d.is_default
        WHERE e.tenant_id = $1 ORDER BY e.status, lower(e.code)`, [DEFAULT_TENANT_ID]);
    return new Map(r.rows.map((e) => [e.code.toLowerCase(), e]));
  }

  private async plan(q: Pick<PoolClient, "query">, me: SessionUser, id: string, body: unknown) {
    const b = parse(PlanBody, body);
    const [t, known, groups] = [await this.uploads.table(me, id, b.container), await this.existing(q), await this.groups(q)];
    const changes: Change[] = [], problems: Problem[] = [], seen = new Set<string>();
    let same = 0;
    t.rows.forEach((r, i) => {
      if (i <= b.headerRow || !r.some((c) => c.trim())) return;
      const cell = (f: FieldName) => { const n = b.columns[f]; return n === null ? "" : (r[n] ?? "").trim(); };
      const code = cell("code"), row = i + 1, bad = (problem: Problem["problem"], value: string) => { problems.push({ row, code: code.slice(0, 60), problem, value: value.slice(0, 80) }); };
      if (!code) return bad("no_code", r.filter((c) => c.trim()).slice(0, 3).join(", "));
      const long = FIELDS.find((f) => cell(f).length > MAX[f]);
      if (long) return bad("too_long", cell(long));
      if (seen.has(code.toLowerCase())) return bad("repeated", code);
      seen.add(code.toLowerCase());
      const values: Change["values"] = {};
      for (const f of ["name", "department", "site"] as const) if (cell(f)) values[f] = cell(f);
      if (cell("payGroup")) { const g = groups.get(cell("payGroup").toLowerCase()); if (!g) return bad("unknown_pay_group", cell("payGroup")); values.payGroup = g.name; }
      for (const f of ["joinedOn", "leftOn"] as const) {
        const text = cell(f).replace(/[T\s]+\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*([AaPp][Mm])?$/, "");   // a date cell may carry midnight
        if (!text) continue;
        const d = parseDatePart(text, b.dateOrder);
        if (!d || d.y < 1950 || d.y > 2100) return bad("bad_date", cell(f));
        values[f] = `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
      }
      const old = known.get(code.toLowerCase()) ?? null;
      const joined = values.joinedOn ?? old?.joinedOn, left = values.leftOn ?? old?.leftOn;
      if (joined && left && left < joined) return bad("left_before_joined", `${joined} / ${left}`);
      const changed = (Object.keys(values) as FieldName[]).filter((f) => values[f] !== (old?.[f] ?? ""));
      if (old && !changed.length) { same++; return; }
      changes.push({ row, code, existing: old, values, changed });
    });
    return { changes, problems, same };
  }
}
