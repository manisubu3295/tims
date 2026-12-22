import { Connection, Request, TYPES, type ConnectionConfiguration } from "tedious";
import type { Dialect, SqlConnection } from "./sqlread";
import { ConnectorError } from "./types";

export interface MssqlLogin {
  server: string; port?: number | undefined; instance?: string | undefined; database: string; user: string; password: string;
  /** set for a Windows login; empty for a SQL Server login */
  domain?: string | undefined;
  /** off only for old servers that cannot encrypt. The Admin chooses it; TIMS never falls back by itself. */
  encrypt: boolean;
}

export const MSSQL: Dialect = {
  name: "mssql",
  quote: (i) => `[${i.replace(/]/g, "]]")}]`,
  param: (n) => `@p${n}`,
  dateText: (e) => `CONVERT(varchar(19), ${e}, 120)`,
  toDate: (p) => `CONVERT(datetime, ${p}, 120)`,
};

function problem(e: unknown): ConnectorError {
  const x = e as { code?: string; message?: string; number?: number };
  const reason = String(x?.message ?? e).slice(0, 200);
  if (x?.code === "ELOGIN" || x?.number === 18456) return new ConnectorError("login_failed", { reason });
  if (["ESOCKET", "ETIMEOUT", "EINSTLOOKUP", "ECONNCLOSED", "ENOTOPEN"].includes(String(x?.code))) return new ConnectorError("server_unreachable", { reason });
  return new ConnectorError("query_failed", { reason });
}

/** Read-only by intent: only SELECT statements are ever sent, with the login the client gives us. */
export async function openMssql(l: MssqlLogin, timeouts = { connectMs: 15_000, queryMs: 120_000 }): Promise<SqlConnection> {
  const cfg: ConnectionConfiguration = {
    server: l.server,
    authentication: l.domain ? { type: "ntlm", options: { domain: l.domain, userName: l.user, password: l.password } }
      : { type: "default", options: { userName: l.user, password: l.password } },
    options: {
      database: l.database, encrypt: l.encrypt, trustServerCertificate: true, readOnlyIntent: true, appName: "TIMS",
      connectTimeout: timeouts.connectMs, requestTimeout: timeouts.queryMs,
      ...(l.instance ? { instanceName: l.instance } : { port: l.port ?? 1433 }),
    },
  };
  const c = new Connection(cfg);
  c.on("error", () => { /* a dropped line also fails the running query, which is where it is handled */ });
  await new Promise<void>((resolve, reject) => c.connect((e) => (e ? reject(problem(e)) : resolve())));
  const query: SqlConnection["query"] = (sql, params = []) => new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const r = new Request(sql, (e) => (e ? reject(problem(e)) : resolve(rows)));
    params.forEach((v, i) => (typeof v === "number" ? r.addParameter(`p${i + 1}`, TYPES.BigInt, v) : r.addParameter(`p${i + 1}`, TYPES.NVarChar, v)));
    r.on("row", (cols: { metadata: { colName: string }; value: unknown }[]) => rows.push(Object.fromEntries(cols.map((x) => [x.metadata.colName, x.value]))));
    c.execSql(r);
  });
  return {
    dialect: MSSQL,
    // wait briefly for the vendor's own writes, never for ever
    query: (sql, params) => query(`SET LOCK_TIMEOUT 15000; ${sql}`, params),
    canWrite: async () => Number((await query("SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'INSERT') AS w"))[0]?.w ?? 0) === 1,
    close: async () => { c.close(); },
  };
}
