import type { PoolClient } from "pg";
import type { Mapping, ParseResult, ParsedMachine, ParsedPunch } from "@tims/connectors";
import { canImport, coverage, inRange, isMissingName, punchesAfterLeaving, DEFAULT_TENANT_ID, type DayRange } from "@tims/domain";
import { AppError } from "../errors";
import { auditSql, type Actor } from "../audit.service";
import { applyMatches, loadPeople, planMatches, type PersonRow } from "./relink";
import type { TimesheetService } from "../timesheet/timesheet.service";

type Q = Pick<PoolClient, "query">;
export const IMPORT_LOCK = 7315004010;

export type MachineChoice = { machineId: string } | { newName: string } | { ignore: true };
export interface FileFacts { name: string; size: number; sha256: string | null }

export interface SourceRow { id: string; name: string; no: number }

type MachineRes =
  | { kind: "existing"; how: "serial" | "linked" | "chosen"; machineId: string; name: string; ignored: boolean; ownerSourceId: string; ownerSourceName: string }
  | { kind: "new"; name: string; serial: string | null; ignored: boolean }
  | { kind: "needed" };

export interface Prepared {
  file: FileFacts | null; source: SourceRow; parsed: ParseResult; range: DayRange | null;
  machines: { m: ParsedMachine; res: MachineRes }[];
  /** in range, one per unique key, on machines not ignored */
  punches: ParsedPunch[];
  counts: { outside: number; duplicates: number; ignored: number };
  fileFirst: string | null; fileLast: string | null;
  /** source of each machine key whose numbers the punches use */
  ownerOf: Map<string, string>;
  people: PersonRow[];
}


export interface PrepareInput {
  source: SourceRow; parsed: ParseResult; range: DayRange | null; file: FileFacts | null;
  choices?: Record<string, MachineChoice>;
  /** read by the service: a machine nobody has seen yet is added and listed for the Admin, instead of asking */
  auto?: boolean;
  /** punches outside the range that are wanted all the same (old ones that arrived late) */
  also?: (p: ParsedPunch) => boolean;
}

/**
 * From parsed punches to stored punches, employees and adjustments. Manual upload and automatic reading both end here,
 * so the same punch cannot be stored twice whichever way it came.
 */
export class ImportPipeline {
  constructor(private readonly timesheet: TimesheetService) {}

  private async resolveMachines(q: Q, source: SourceRow, machines: ParsedMachine[], choices: Record<string, MachineChoice>, auto: boolean) {
    const out: { m: ParsedMachine; res: MachineRes }[] = [];
    for (const m of machines) {
      if (m.punches === 0) continue;
      const choice = choices[m.key];
      const ignoreChoice = !!choice && "ignore" in choice;
      const existing = async (how: "serial" | "linked" | "chosen", where: string, arg: string) => {
        const r = await q.query<{ id: string; name: string; status: string; source_id: string; source_name: string }>(
          `SELECT m.id, m.name, m.status, m.source_id, s.name source_name FROM machine m JOIN source s ON s.id = m.source_id
            WHERE m.tenant_id = $1 AND ${where}`, [DEFAULT_TENANT_ID, arg]);
        const x = r.rows[0];
        return x ? { kind: "existing" as const, how, machineId: x.id, name: x.name, ignored: x.status === "ignored" || ignoreChoice,
          ownerSourceId: x.source_id, ownerSourceName: x.source_name } : null;
      };
      let res: MachineRes | null = null;
      if (m.serial) res = await existing("serial", "upper(m.serial) = upper($2)", m.serial)
        ?? { kind: "new", name: m.name || `Machine ${m.serial}`, serial: m.serial, ignored: ignoreChoice };
      // The user's choice beats a remembered link: files without a machine column may come from a different machine each time.
      if (!res && !choice) {
        const link = await q.query<{ machine_id: string }>("SELECT machine_id FROM machine_link WHERE source_id = $1 AND vendor_key = $2", [source.id, m.key]);
        if (link.rows[0]) res = await existing("linked", "m.id = $2", link.rows[0].machine_id);
      }
      if (!res && choice) {
        if ("machineId" in choice) {
          res = await existing("chosen", "m.id = $2", choice.machineId);
          // A machine reads its enrolled numbers from one source, so only that source's machines can be chosen.
          if (!res || res.kind !== "existing" || res.ownerSourceId !== source.id) throw new AppError("validation_failed", 400, [{ field: `machines.${m.key}`, problem: "machine_not_in_source" }]);
        } else if ("newName" in choice) res = { kind: "new", name: choice.newName, serial: null, ignored: false };
        else res = { kind: "new", name: m.name || (m.key ? `Machine ${m.key}` : "Ignored machine"), serial: null, ignored: true };
      }
      if (!res && auto) res = { kind: "new", name: m.name || (m.key ? `Machine ${m.key}` : source.name), serial: null, ignored: false };
      out.push({ m, res: res ?? { kind: "needed" } });
    }
    return out;
  }

  async prepare(q: Q, { source, parsed, range, file, choices = {}, auto = false, also }: PrepareInput): Promise<Prepared> {
    const machines = await this.resolveMachines(q, source, parsed.machines, choices, auto);
    const byKey = new Map(machines.map((x) => [x.m.key, x.res]));
    const ownerOf = new Map<string, string>();
    for (const [k, r] of byKey) ownerOf.set(k, r.kind === "existing" ? r.ownerSourceId : source.id);

    const seen = new Set<string>();
    const punches: ParsedPunch[] = [];
    let outside = 0, duplicates = 0, ignored = 0, fileFirst: string | null = null, fileLast: string | null = null;
    for (const p of parsed.punches) {
      if (!fileFirst || p.at < fileFirst) fileFirst = p.at;
      if (!fileLast || p.at > fileLast) fileLast = p.at;
      if (!inRange(p.at, range) && !also?.(p)) { outside++; continue; }
      const res = byKey.get(p.machineKey);
      if (res && res.kind !== "needed" && res.ignored) { ignored++; continue; }
      const k = `${p.machineKey}\u0001${p.enrolled}\u0001${p.at}`;
      if (seen.has(k)) { duplicates++; continue; }
      seen.add(k); punches.push(p);
    }
    // the source's stored person list, overlaid with this file's list
    const people = new Map((await loadPeople(q, source.id)).map((p) => [p.key, p]));
    for (const p of parsed.people) people.set(p.key, { ...p });
    return { file, source, parsed, range, machines, punches, counts: { outside, duplicates, ignored }, fileFirst, fileLast, ownerOf, people: [...people.values()] };
  }

  /** Punches of this file already stored (same machine, number and time). */
  async alreadyStored(q: Q, p: Prepared): Promise<number> {
    const ids = new Map<string, string>();
    for (const x of p.machines) if (x.res.kind === "existing") ids.set(x.m.key, x.res.machineId);
    const rows = p.punches.filter((x) => ids.has(x.machineKey));
    let total = 0;
    for (let i = 0; i < rows.length; i += 20_000) {
      const c = rows.slice(i, i + 20_000);
      const r = await q.query<{ n: string }>(
        `SELECT count(*) n FROM unnest($1::uuid[], $2::text[], $3::timestamp[]) t(m, e, a)
           JOIN raw_punch r ON r.machine_id = t.m AND r.enrolled = t.e AND r.punch_at = t.a`,
        [c.map((x) => ids.get(x.machineKey)), c.map((x) => x.enrolled), c.map((x) => x.at)]);
      total += Number(r.rows[0]!.n);
    }
    return total;
  }

  private resigned(p: Prepared) {
    const last = new Map<string, string>();
    for (const x of p.punches) if ((p.ownerOf.get(x.machineKey) ?? p.source.id) === p.source.id) {
      const d = x.at.slice(0, 10); if ((last.get(x.enrolled) ?? "") < d) last.set(x.enrolled, d);
    }
    return p.people.filter((x) => punchesAfterLeaving(x.status, x.leftOn, last.get(x.deviceCode) ?? null))
      .map((x) => ({ enrolled: x.deviceCode, code: x.code, name: x.name, leftOn: x.leftOn, lastPunch: last.get(x.deviceCode)! }))
      .sort((a, b) => a.enrolled.localeCompare(b.enrolled, "en", { numeric: true }));
  }

  private enrolledBySource(p: Prepared): Map<string, Set<string>> {
    const m = new Map<string, Set<string>>([[p.source.id, new Set(p.people.map((x) => x.deviceCode))]]);
    for (const x of p.punches) {
      const s = p.ownerOf.get(x.machineKey) ?? p.source.id;
      if (!m.has(s)) m.set(s, new Set());
      m.get(s)!.add(x.enrolled);
    }
    return m;
  }

  /** What an import would do. Changes nothing. */
  async preview(q: Q, p: Prepared) {
    const existing = await this.alreadyStored(q, p);
    const plan = await planMatches(q, p.source.id, p.people, this.enrolledBySource(p).get(p.source.id)!);
    const people = new Map(p.people.map((x) => [x.deviceCode, x]));
    const machineName = new Map(p.machines.map((x) => [x.m.key, x.res.kind === "needed" ? null : x.res.name]));
    const sample = [...p.punches].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(0, 50)
      .map((x) => {
        const who = people.get(x.enrolled);
        // a person in the file with an empty name (or only the code) is "no name", not "not matched"
        return { at: x.at, enrolled: x.enrolled, inFile: !!who, code: who?.code ?? null,
          name: who && !isMissingName(who.name, who.code ?? "", x.enrolled) ? who.name : null, machine: machineName.get(x.machineKey) ?? null, direction: x.direction };
      });
    const cov = coverage(p.range, p.fileFirst?.slice(0, 10) ?? null, p.fileLast?.slice(0, 10) ?? null);
    return {
      source: { id: p.source.id, name: p.source.name },
      file: { name: p.file?.name ?? null, first: p.fileFirst, last: p.fileLast, rowsRead: p.parsed.rowsRead, punches: p.parsed.punches.length,
        rejectedCount: p.parsed.rejectedCount, rejected: p.parsed.rejected.slice(0, 20), profile: p.parsed.profile, format: p.parsed.format },
      range: p.range, coverage: cov,
      machines: p.machines.map(({ m, res }) => ({ key: m.key, name: m.name, serial: m.serial, punches: m.punches, first: m.first, last: m.last,
        resolution: res.kind === "existing"
          ? { kind: res.how, machineId: res.machineId, machineName: res.name, ignored: res.ignored, otherSource: res.ownerSourceId !== p.source.id ? res.ownerSourceName : null }
          : res.kind === "new" ? { kind: "new", machineName: res.name, ignored: res.ignored } : { kind: "needed" } })),
      needsMachineChoice: p.machines.some((x) => x.res.kind === "needed"),
      counts: { inRange: p.punches.length, new: p.punches.length - existing, alreadyStored: existing, ...p.counts,
        employees: new Set(p.punches.map((x) => `${p.ownerOf.get(x.machineKey)}|${x.enrolled}`)).size },
      matching: plan.counts,
      resignedPunching: this.resigned(p).slice(0, 50),
      sample,
    };
  }

  /** Runs inside the caller's transaction, after `IMPORT_LOCK` is taken: all of it lands or none of it does. */
  async commit(client: PoolClient, p: Prepared, { me, kind, choices = {}, mapping }: { me: Actor; kind: "upload" | "auto"; choices?: Record<string, MachineChoice>; mapping?: Mapping | undefined }) {
    if (!canImport().allowed) throw new AppError("licence_import_blocked", 403);
    const t0 = Date.now();
    if (p.machines.some((x) => x.res.kind === "needed")) throw new AppError("machine_choice_needed", 422, p.machines.filter((x) => x.res.kind === "needed").map((x) => x.m.key));

    // machines
    const machineId = new Map<string, string>();
    for (const { m, res } of p.machines) {
      if (res.kind === "existing") {
        machineId.set(m.key, res.machineId);
        await client.query(
          `INSERT INTO machine_link (source_id, vendor_key, machine_id) VALUES ($1, $2, $3)
           ON CONFLICT (source_id, vendor_key) DO UPDATE SET machine_id = EXCLUDED.machine_id`, [p.source.id, m.key, res.machineId]);
        if (res.how === "chosen" && choices[m.key] && "ignore" in choices[m.key]!) await client.query("UPDATE machine SET status = 'ignored' WHERE id = $1", [res.machineId]);
      } else if (res.kind === "new") {
        const r = await client.query<{ id: string }>(
          "INSERT INTO machine (tenant_id, source_id, name, serial, status, reviewed) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
          [DEFAULT_TENANT_ID, p.source.id, res.name.slice(0, 80), res.serial, res.ignored ? "ignored" : "included", kind === "upload"]);
        machineId.set(m.key, r.rows[0]!.id);
        await client.query("INSERT INTO machine_link (source_id, vendor_key, machine_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [p.source.id, m.key, r.rows[0]!.id]);
      }
    }

    const batch = await client.query<{ id: string }>(
      `INSERT INTO import_batch (tenant_id, source_id, kind, file_name, file_size, file_sha256, format, profile, mapping, range_from, range_to, created_by)
       VALUES ($1, $2, $12, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [DEFAULT_TENANT_ID, p.source.id, p.file?.name ?? null, p.file?.size ?? null, p.file?.sha256 ?? null, p.parsed.format, p.parsed.profile,
       mapping ? JSON.stringify(mapping) : null, p.range?.from ?? null, p.range?.to ?? null, me.id, kind]);
    const importId = batch.rows[0]!.id;

    // the source's person list (allow-listed fields only)
    const fp = p.parsed.people;
    for (let i = 0; i < fp.length; i += 5000) {
      const c = fp.slice(i, i + 5000);
      await client.query(
        `INSERT INTO source_person (source_id, key, code, device_code, name, status, department, joined_on, left_on)
         SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::date[], $9::date[])
         ON CONFLICT (source_id, key) DO UPDATE SET code = COALESCE(EXCLUDED.code, source_person.code), device_code = EXCLUDED.device_code,
           name = COALESCE(EXCLUDED.name, source_person.name), status = COALESCE(EXCLUDED.status, source_person.status),
           department = COALESCE(EXCLUDED.department, source_person.department), joined_on = COALESCE(EXCLUDED.joined_on, source_person.joined_on),
           left_on = COALESCE(EXCLUDED.left_on, source_person.left_on), seen_at = now()`,
        [p.source.id, c.map((x) => x.key), c.map((x) => x.code), c.map((x) => x.deviceCode), c.map((x) => x.name?.slice(0, 120) ?? null),
         c.map((x) => x.status), c.map((x) => x.department), c.map((x) => x.joinedOn), c.map((x) => x.leftOn)]);
    }

    // punches: only ever added; the unique key makes a repeat import add nothing
    let added = 0, first: string | null = null, last: string | null = null;
    for (let i = 0; i < p.punches.length; i += 20_000) {
      const c = p.punches.slice(i, i + 20_000);
      for (const x of c) { if (!first || x.at < first) first = x.at; if (!last || x.at > last) last = x.at; }
      const r = await client.query(
        `INSERT INTO raw_punch (machine_id, enrolled, punch_at, direction, import_id)
         SELECT m, e, a, d, $5 FROM unnest($1::uuid[], $2::text[], $3::timestamp[], $4::text[]) t(m, e, a, d)
         ON CONFLICT (machine_id, enrolled, punch_at) DO NOTHING`,
        [c.map((x) => machineId.get(x.machineKey)), c.map((x) => x.enrolled), c.map((x) => x.at), c.map((x) => x.direction?.slice(0, 20) ?? null), importId]);
      added += r.rowCount ?? 0;
    }

    // the vendor's own day results: for the comparison report only
    const vd = (p.parsed.vendorDays ?? []).filter((v) => inRange(v.day, p.range));
    for (let i = 0; i < vd.length; i += 10_000) {
      const c = vd.slice(i, i + 10_000);
      await client.query(
        `INSERT INTO vendor_day (source_id, enrolled, day, first_in, last_out, status, import_id)
         SELECT $1, e, d, i, o, s, $2 FROM unnest($3::text[], $4::date[], $5::timestamp[], $6::timestamp[], $7::text[]) t(e, d, i, o, s)
         ON CONFLICT (source_id, enrolled, day) DO UPDATE SET first_in = EXCLUDED.first_in, last_out = EXCLUDED.last_out, status = EXCLUDED.status, import_id = EXCLUDED.import_id`,
        [p.source.id, importId, c.map((x) => x.deviceCode), c.map((x) => x.day), c.map((x) => x.firstIn), c.map((x) => x.lastOut), c.map((x) => x.status)]);
    }

    // enrolled numbers and employees
    let created = 0;
    const matching = { linked: 0, create: 0, suggested: 0, unmatched: 0, ambiguous: 0 };
    for (const [sourceId, nums] of this.enrolledBySource(p)) {
      await client.query(
        "INSERT INTO enrolment (source_id, enrolled, state) SELECT $1, e, 'unmatched' FROM unnest($2::text[]) e ON CONFLICT DO NOTHING",
        [sourceId, [...nums]]);
      const open = await client.query<{ enrolled: string }>("SELECT enrolled FROM enrolment WHERE source_id = $1 AND state <> 'linked'", [sourceId]);
      const people = await loadPeople(client, sourceId);
      const plan = await planMatches(client, sourceId, people, open.rows.map((r) => r.enrolled));
      created += await applyMatches(client, sourceId, plan, people);
      if (sourceId === p.source.id) Object.assign(matching, plan.counts);
    }
    const states = await client.query<{ state: string; n: string }>("SELECT state, count(*) n FROM enrolment WHERE source_id = $1 GROUP BY state", [p.source.id]);
    const enrolments = Object.fromEntries(states.rows.map((r) => [r.state, Number(r.n)]));

    const resigned = this.resigned(p).length;

    // machines' data now known complete up to their newest punch; punches for locked periods become adjustments
    await this.timesheet.advanceComplete(client, importId);
    const span = (await client.query(
      `SELECT to_char(min(punch_at), 'YYYY-MM-DD HH24:MI:SS') a, to_char(max(punch_at), 'YYYY-MM-DD HH24:MI:SS') b FROM raw_punch WHERE import_id = $1`,
      [importId])).rows[0];
    const adjustments = span.a ? await this.timesheet.adjustLocked(client, span.a, span.b) : 0;
    await client.query(
      `UPDATE import_batch SET rows_read = $2, rows_rejected = $3, punches_in_range = $4, punches_new = $5, punches_existing = $6,
         punches_ignored = $7, employees_created = $8, rejected_sample = $9, first_punch = $10, last_punch = $11, finished_at = now() WHERE id = $1`,
      [importId, p.parsed.rowsRead, p.parsed.rejectedCount, p.punches.length, added, p.punches.length - added, p.counts.ignored, created,
       JSON.stringify(p.parsed.rejected.slice(0, 20)), first, last]);
    await auditSql(client, "import.completed", me, { type: "import", id: importId }, {
      format: p.parsed.format, profile: p.parsed.profile, inRange: p.punches.length, added, existing: p.punches.length - added,
      rejected: p.parsed.rejectedCount, employeesCreated: created, adjustments, ms: Date.now() - t0,
    });
    return {
      importId, counts: { inRange: p.punches.length, added, alreadyStored: p.punches.length - added, ignored: p.counts.ignored,
        outside: p.counts.outside, duplicates: p.counts.duplicates, rejected: p.parsed.rejectedCount },
      employeesCreated: created, matching, enrolments, resignedPunching: resigned, first, last, adjustments, seconds: (Date.now() - t0) / 1000,
    };
  }
}
