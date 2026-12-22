// Phase 0, test 3: read SQL Server read-only.
//   node t3-mssql/test.mjs sql  <server> <port|0> <database> <user> <password>
//   node t3-mssql/test.mjs ntlm <server> <port|0> <database> <DOMAIN or PC name> <user> <password>
// "ntlm" = a Windows login given by name and password (works from Node via tedious).
// Logging in as the *current* Windows account with no password (integrated/SSPI) is NOT possible in tedious;
// that case needs the small C# helper (Microsoft.Data.SqlClient). See docs/DECISIONS.md.
import { Connection, Request } from "tedious";
const [mode, server, port, database, ...rest] = process.argv.slice(2);
const auth = mode === "sql"
  ? { type: "default", options: { userName: rest[0], password: rest[1] } }
  : { type: "ntlm", options: { domain: rest[0], userName: rest[1], password: rest[2] } };
const cfg = { server, authentication: auth,
  options: { database, encrypt: false, trustServerCertificate: true, readOnlyIntent: true, connectTimeout: 15000,
             ...(Number(port) ? { port: Number(port) } : {}) } };
const c = new Connection(cfg);
const q = (sql) => new Promise((res, rej) => { const rows = []; const r = new Request(sql, (e) => (e ? rej(e) : res(rows)));
  r.on("row", (cols) => rows.push(Object.fromEntries(cols.map((x) => [x.metadata.colName, x.value])))); c.execSql(r); });
c.on("connect", async (err) => {
  if (err) { console.log(JSON.stringify({ result: "FAIL", step: "connect", error: err.message })); process.exit(1); }
  try {
    const who = await q("SELECT SUSER_SNAME() AS login, @@VERSION AS version");
    // list real tables first: never assume a name exists
    const tables = await q("SELECT TABLE_SCHEMA AS s, TABLE_NAME AS t FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_TYPE='BASE TABLE' ORDER BY 2");
    const logs = tables.filter((x) => /^DeviceLogs/i.test(x.t)).map((x) => x.t);
    const counts = [];
    for (const t of logs.slice(0, 24)) counts.push({ table: t, rows: (await q(`SELECT COUNT_BIG(*) AS n FROM [${t.replace(/]/g, "]]")}]`))[0].n });
    console.log(JSON.stringify({ result: "PASS", mode, login: who[0].login, version: String(who[0].version).split("\n")[0],
      tables: tables.length, deviceLogTables: counts }, null, 2));
  } catch (e) { console.log(JSON.stringify({ result: "FAIL", step: "query", error: e.message })); process.exitCode = 1; }
  c.close();
});
c.connect();
