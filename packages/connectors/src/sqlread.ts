import essl from "./profiles/essl.json";
import zkteco from "./profiles/zkteco.json";
import type { ParsedPerson, ParseResult, TableMark } from "./types";
import { ConnectorError } from "./types";
import { Collector, normaliseEnrolled } from "./mapping";
import { YEAR_MIN, currentMaxYear } from "./wallclock";

export interface Dialect {
  name: "mssql" | "postgres";
  quote(identifier: string): string;
  param(n: number): string;
  /** a date and time column as "YYYY-MM-DD HH:MM:SS" text, so no driver can shift it between time zones */
  dateText(expr: string): string;
  toDate(param: string): string;
}
/** One read-only connection to a client's database. Values always travel as parameters. */
export interface SqlConnection {
  dialect: Dialect;
  query(sql: string, params?: (string | number)[]): Promise<Record<string, unknown>[]>;
  /** true: this login could change data; the client is asked for a read-only one */
  canWrite?(): Promise<boolean>;
  close(): Promise<void>;
}

export interface SqlProfile {
  id: string; name: string;
  punches: { tables: string; at: string; id?: string | undefined; enrolled?: string | undefined; person?: string | undefined; machine?: string | undefined; direction?: string | undefined };
  machines?: { table: string; key: string; name: string; serial: string };
  departments?: { table: string; key: string; name: string };
  people?: { table: string; key: string; enrolled: string; code?: string; name?: string; status?: string; department?: string; joined?: string; left?: string };
}
export const PROFILES = { essl, zkteco } as const;

/** A table the Admin matched by hand, for a system without a profile. */
export interface CustomTable { table: string; enrolled: string; at: string; id?: string | undefined; machine?: string | undefined; direction?: string | undefined }

/** Never offered or read: templates, photos, passwords and ID numbers. */
const BLOCKED = /(template|bio|face|finger|photo|passw|aadhaar)/i;

export interface DbTable { schema: string; name: string; columns: string[] }
export async function sqlTables(c: SqlConnection): Promise<DbTable[]> {
  const q = c.dialect.quote;
  const rows = await c.query(`SELECT c.TABLE_SCHEMA AS ${q("s")}, c.TABLE_NAME AS ${q("t")}, c.COLUMN_NAME AS ${q("c")}
     FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES x ON x.TABLE_SCHEMA = c.TABLE_SCHEMA AND x.TABLE_NAME = c.TABLE_NAME
    WHERE x.TABLE_TYPE = 'BASE TABLE' AND c.TABLE_SCHEMA NOT IN ('information_schema', 'pg_catalog', 'sys')
    ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION`);
  const out = new Map<string, DbTable>();
  for (const r of rows) {
    const schema = String(r.s), name = String(r.t), column = String(r.c), k = `${schema}\u0001${name}`;
    if (BLOCKED.test(name)) continue;
    if (!out.has(k)) out.set(k, { schema, name, columns: [] });
    if (!BLOCKED.test(column)) out.get(k)!.columns.push(column);
  }
  return [...out.values()];
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** The database's own spelling of a column. A name that is not in its list is never put into a query. */
function column(t: DbTable, wanted: string | undefined, required = true): string | null {
  const found = wanted ? t.columns.find((c) => same(c, wanted)) ?? null : null;
  if (!found && required) throw new ConnectorError("profile_columns_missing", { table: t.name, column: wanted });
  return found;
}

export function sqlProfile(tables: DbTable[]): SqlProfile | null {
  const has = (n: string) => tables.some((t) => same(t.name, n));
  if (has("Employees") && has("Devices") && tables.some((t) => new RegExp(essl.punches.tables, "i").test(t.name))) return essl;
  if (has("CHECKINOUT") && has("USERINFO")) return zkteco;
  return null;
}

export interface SqlReadOptions {
  /** days to read, both included; a null bound is open */
  from: string | null; to: string | null;
  /** last run's marks: rows above them are read whatever their date, because machines deliver old punches late */
  marks?: Record<string, TableMark> | undefined;
  custom?: CustomTable | undefined;
  maxYear?: number | undefined;
}

export async function readSql(c: SqlConnection, o: SqlReadOptions): Promise<ParseResult> {
  const d = c.dialect, maxYear = o.maxYear ?? currentMaxYear();
  const tables = await sqlTables(c);
  const profile: SqlProfile | null = o.custom ? { id: "custom", name: "", punches: { ...o.custom, tables: "" } } : sqlProfile(tables);
  if (!profile) throw new ConnectorError("profile_not_found", { tables: tables.length });
  const ref = (t: DbTable) => `${d.quote(t.schema)}.${d.quote(t.name)}`;
  const find = (n: string) => tables.find((t) => same(t.name, n)) ?? null;
  const out = new Collector(), tablesRead: string[] = [];
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v).trim() || null);
  const rowsOf = (t: DbTable, cols: Record<string, string | null>, dates: string[] = []) => {
    const list = Object.entries(cols).filter((x): x is [string, string] => !!x[1])
      .map(([as, name]) => `${dates.includes(as) ? d.dateText(d.quote(name)) : d.quote(name)} AS ${d.quote(as)}`);
    tablesRead.push(t.name);
    return c.query(`SELECT ${list.join(", ")} FROM ${ref(t)}`);
  };

  const mt = profile.machines && find(profile.machines.table);
  if (mt) {
    const m = profile.machines!, key = column(mt, m.key, false);
    if (key) for (const x of await rowsOf(mt, { key, name: column(mt, m.name, false), serial: column(mt, m.serial, false) })) out.machine(String(x.key), str(x.name), str(x.serial));
  }
  const depts = new Map<string, string>();
  const dt = profile.departments && find(profile.departments.table);
  if (dt) {
    const key = column(dt, profile.departments!.key, false), name = column(dt, profile.departments!.name, false);
    if (key && name) for (const x of await rowsOf(dt, { key, name })) { const n = str(x.name); if (n) depts.set(String(x.key), n); }
  }
  const people: ParsedPerson[] = [], numberOf = new Map<string, string>();
  if (profile.people) {
    const p = profile.people, t = find(p.table);
    if (!t) throw new ConnectorError("profile_columns_missing", { table: p.table });
    const day = (v: unknown) => { const s = str(v)?.slice(0, 10) ?? null; return s && s > "1900-01-02" ? s : null; };
    const cols = { key: column(t, p.key), enrolled: column(t, p.enrolled), code: column(t, p.code, false), name: column(t, p.name, false), status: column(t, p.status, false),
      department: column(t, p.department, false), joined: column(t, p.joined, false), left: column(t, p.left, false) };
    for (const x of await rowsOf(t, cols, ["joined", "left"])) {
      const deviceCode = normaliseEnrolled(String(x.enrolled ?? ""));
      if (!deviceCode) continue;
      numberOf.set(String(x.key), deviceCode);
      const status = str(x.status);
      people.push({ key: String(x.key), code: str(x.code), deviceCode, name: str(x.name),
        status: status ? (/resign|left|inactive|terminat|relie/i.test(status) ? "left" : "active") : null,
        department: depts.get(String(x.department)) ?? null, joinedOn: day(x.joined), leftOn: day(x.left) });
    }
  }

  const p = profile.punches, marks: Record<string, TableMark> = {};
  const logs = o.custom ? tables.filter((t) => t.name === o.custom!.table || `${t.schema}.${t.name}` === o.custom!.table).slice(0, 1)
    : tables.filter((t) => new RegExp(p.tables, "i").test(t.name));
  if (!logs.length) throw new ConnectorError("table_not_found", { name: o.custom?.table ?? p.tables });
  for (const t of logs) {
    const id = column(t, p.id, false), at = column(t, p.at)!, who = column(t, p.person ?? p.enrolled)!;
    const machine = column(t, p.machine, !!o.custom?.machine), dir = column(t, p.direction, false);
    const name = `${t.schema}.${t.name}`, before = o.marks?.[name];
    // First where the table stands, then the rows: a punch that arrives in between is simply read again next time.
    const mark = (await c.query(`SELECT COUNT(*) AS ${d.quote("n")}${id ? `, MAX(${d.quote(id)}) AS ${d.quote("m")}` : ""} FROM ${ref(t)}`))[0]!;
    const now = marks[name] = { rows: Number(mark.n), max: Number(mark.m ?? 0) };
    if (!now.rows) continue;
    const params: (string | number)[] = [], q = (v: string | number) => { params.push(v); return d.param(params.length); };
    const span: string[] = [];
    if (o.from) span.push(`${d.quote(at)} >= ${d.toDate(q(`${o.from} 00:00:00`))}`);
    if (o.to) span.push(`${d.quote(at)} <= ${d.toDate(q(`${o.to} 23:59:59`))}`);
    let where = span.length ? `(${span.join(" AND ")})` : "";
    // Numbers that went backwards mean the database was replaced or restored: read that table again from its start.
    if (where && id && o.marks) where += ` OR ${d.quote(id)} > ${q(before && now.max >= before.max ? before.max : 0)}`;
    const fields = [[who, "who"], [at, "at"], [id, "id"], [machine, "machine"], [dir, "dir"]].filter((x) => x[0])
      .map(([n, as]) => `${as === "at" ? d.dateText(d.quote(n!)) : d.quote(n!)} AS ${d.quote(as!)}`);
    let row = 0;
    for (const x of await c.query(`SELECT ${fields.join(", ")} FROM ${ref(t)}${where ? ` WHERE ${where}` : ""}`, params)) {
      row++; out.rowsRead++;
      const enrolled = p.person ? numberOf.get(String(x.who)) ?? null : normaliseEnrolled(String(x.who ?? ""));
      if (!enrolled) { out.reject(row, p.person ? "person_unknown" : "enrolled_missing"); continue; }
      const when = str(x.at)?.slice(0, 19) ?? null;
      if (!when) { out.reject(row, "date_missing"); continue; }
      const y = Number(when.slice(0, 4));
      if (y < YEAR_MIN || y > maxYear) { out.reject(row, "date_out_of_range", when); continue; }
      out.punch({ machineKey: str(x.machine) ?? "", enrolled, at: when, direction: str(x.dir) });
    }
    tablesRead.push(t.name);
  }
  const known = profile.id === "essl" || profile.id === "zkteco" ? profile.id : null;
  return { ...out.result("sql", known, people, tablesRead), marks };
}
