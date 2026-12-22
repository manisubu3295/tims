import { createPool, loadConnection, migrate } from "@tims/db";
import { configFromEnv } from "./config";
import { createApp, VERSION } from "./app";
import { join } from "node:path";
import { BackupService } from "./backup/backup.service";
import { defaultPgBin, finishSwap, type DbTools } from "./backup/database";
import { SessionService } from "./auth/session";
import { UploadsService } from "./punches/uploads.service";

async function main() {
  const t0 = performance.now();
  const cfg = configFromEnv();
  const login = loadConnection(cfg.connectionFile), pool = createPool(login, 10);
  const tools: DbTools = { bin: cfg.pgBin ?? defaultPgBin(), app: login, owner: () => loadConnection(cfg.connectionFile, "owner") };

  // The database service may still be starting after a reboot: wait for it rather than fail.
  for (let attempt = 1; ; attempt++) {
    try { await pool.query("SELECT 1"); break; }
    catch (e) {
      if (attempt >= 30) throw e;
      // 3D000: no such database, 55000: closed to connections. Both mean a restore was cut off while switching.
      if (["3D000", "55000"].includes((e as { code?: string }).code ?? "") && await finishSwap(tools).catch(() => false)) { console.warn("a restore was cut off; the previous data is back"); continue; }
      console.warn(`database not ready (attempt ${attempt}), retrying in 2 s`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const m = await migrate(pool);
  if (m.applied.length) console.log(`applied migrations: ${m.applied.join(", ")}`);

  const app = await createApp({ pool, webDir: cfg.webDir, port: cfg.port, dataDir: cfg.dataDir,
    backup: { tools, dir: join(cfg.dataDir, "backup"), version: VERSION } });
  await app.listen(cfg.port, cfg.host);
  console.log(`TIMS API ready on http://${cfg.host}:${cfg.port} in ${Math.round(performance.now() - t0)} ms`);

  const sessions = app.get(SessionService);
  const purge = setInterval(() => sessions.purgeExpired().catch(() => {}), 10 * 60_000);
  const uploads = app.get(UploadsService);
  void uploads.cleanup().catch(() => {});
  const tidy = setInterval(() => uploads.cleanup().catch(() => {}), 60 * 60_000);
  const backups = app.get(BackupService);
  backups.start();
  const stop = async () => { void backups.stop(); clearInterval(purge); clearInterval(tidy); await app.close(); await pool.end().catch(() => {}); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => { console.error("TIMS API failed to start:", e); process.exit(1); });
