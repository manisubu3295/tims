import { createPool, loadConnection, migrate } from "@tims/db";
import { configFromEnv } from "./config";
import { createApp } from "./app";
import { SessionService } from "./auth/session";
import { UploadsService } from "./punches/uploads.service";

async function main() {
  const t0 = performance.now();
  const cfg = configFromEnv();
  const pool = createPool(loadConnection(cfg.connectionFile), 10);

  // The database service may still be starting after a reboot: wait for it rather than fail.
  for (let attempt = 1; ; attempt++) {
    try { await pool.query("SELECT 1"); break; }
    catch (e) {
      if (attempt >= 30) throw e;
      console.warn(`database not ready (attempt ${attempt}), retrying in 2 s`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const m = await migrate(pool);
  if (m.applied.length) console.log(`applied migrations: ${m.applied.join(", ")}`);

  const app = await createApp({ pool, webDir: cfg.webDir, port: cfg.port, dataDir: cfg.dataDir });
  await app.listen(cfg.port, cfg.host);
  console.log(`TIMS API ready on http://${cfg.host}:${cfg.port} in ${Math.round(performance.now() - t0)} ms`);

  const sessions = app.get(SessionService);
  const purge = setInterval(() => sessions.purgeExpired().catch(() => {}), 10 * 60_000);
  const uploads = app.get(UploadsService);
  void uploads.cleanup().catch(() => {});
  const tidy = setInterval(() => uploads.cleanup().catch(() => {}), 60 * 60_000);
  const stop = async () => { clearInterval(purge); clearInterval(tidy); await app.close(); await pool.end().catch(() => {}); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => { console.error("TIMS API failed to start:", e); process.exit(1); });
