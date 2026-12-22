// Development / test database: a private cluster in <repo>/.dev, run as a user process.
//   node packages/installer/scripts/dev-db.mjs [start|stop|reset|status]
// Writes .dev/connection.json in the same format the installer writes (DPAPI-protected passwords).
import { existsSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as pg from "../runtime/pg.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dev = join(repo, ".dev");
const binDir = join(repo, "packages", "installer", "vendor", "pgsql", "bin");
const dataDir = join(dev, "pgdata");
const connFile = join(dev, "connection.json");
const cmd = process.argv[2] ?? "start";

if (!existsSync(join(binDir, "postgres.exe"))) {
  console.error("PostgreSQL binaries missing. Run: node packages/installer/scripts/fetch-vendor.mjs");
  process.exit(1);
}

async function ensure() {
  if (!existsSync(join(dataDir, "PG_VERSION"))) {
    mkdirSync(dev, { recursive: true });
    const port = await pg.findFreePort(55440);
    const superPassword = pg.randomPassword(), appPassword = pg.randomPassword();
    pg.initCluster({ binDir, dataDir, port, superPassword });
    await pg.startUserProcess({ binDir, dataDir });
    pg.createAppDatabase({ binDir, port, superPassword, appPassword });
    pg.writeConnectionFile(connFile, { port, appPassword, superPassword });
    console.log(`dev database ready on 127.0.0.1:${port}`);
  } else if (!pg.isRunning({ binDir, dataDir })) {
    await pg.startUserProcess({ binDir, dataDir });
    console.log("dev database started");
  } else console.log("dev database already running");
}

switch (cmd) {
  case "start": await ensure(); break;
  case "stop": pg.stopUserProcess({ binDir, dataDir }); console.log("stopped"); break;
  case "reset": pg.stopUserProcess({ binDir, dataDir }); rmSync(dev, { recursive: true, force: true }); await ensure(); break;
  case "status": console.log(pg.isRunning({ binDir, dataDir }) ? "running" : "stopped",
    existsSync(connFile) ? `port ${JSON.parse(readFileSync(connFile, "utf8")).port}` : ""); break;
  default: console.error("usage: dev-db.mjs start|stop|reset|status"); process.exit(2);
}
