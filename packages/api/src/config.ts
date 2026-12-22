import { join } from "node:path";

export interface AppConfig {
  /** connection.json written by the installer (or .dev/connection.json in development) */
  connectionFile: string;
  host: string;
  port: number;
  /** built web interface, served as static files; null = API only */
  webDir: string | null;
  /** writable data folder (uploads waiting to be imported); C:\\ProgramData\\TIMS when installed */
  dataDir: string;
  /** folder with pg_dump and pg_restore; found beside the program when not given */
  pgBin: string | null;
}

export function configFromEnv(env = process.env): AppConfig {
  const repo = join(__dirname, "..", "..", "..");
  return {
    connectionFile: env.TIMS_CONNECTION ?? join(repo, ".dev", "connection.json"),
    // Localhost only. LAN access (with HTTPS) is a later Admin setting, off by default.
    host: "127.0.0.1",
    port: Number(env.TIMS_PORT ?? 55480),
    webDir: env.TIMS_WEB_DIR ?? join(repo, "packages", "web", "dist"),
    dataDir: env.TIMS_DATA_DIR ?? join(repo, ".dev", "data"),
    pgBin: env.TIMS_PG_BIN ?? null,
  };
}
