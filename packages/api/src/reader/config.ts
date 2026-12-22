import { z } from "zod";
import { dpapi } from "@tims/db";
import { AppError } from "../errors";

const Text = (max: number) => z.string().trim().min(1).max(max);
const Opt = (max: number) => z.string().trim().max(max).optional().transform((v) => v || undefined);

/** A folder and a file name or pattern. `user` is the login for a shared folder on another PC. */
export const FilesConfig = z.object({
  folder: Text(400).refine((v) => /^([a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(v), "full_path_needed"),
  pattern: Text(200).refine((v) => !/[\\/:"<>|]/.test(v), "file_name_only"),
  user: Opt(200),
});
export const MssqlConfig = z.object({
  server: Text(200).refine((v) => !/[;,\s]/.test(v), "server_name_only"),
  port: z.number().int().min(1).max(65535).optional(),
  instance: Opt(100),
  database: Text(128),
  user: Text(128),
  domain: Opt(100),
  encrypt: z.boolean().default(true),
  custom: z.object({ table: Text(260), enrolled: Text(128), at: Text(128), id: Opt(128), machine: Opt(128), direction: Opt(128) }).optional(),
});
export type FilesConfig = z.infer<typeof FilesConfig>;
export type MssqlConfig = z.infer<typeof MssqlConfig>;

export interface Secrets { password?: string | undefined; filePassword?: string | undefined }

/** Where a stored password may be sent. If this changes, the password must be typed again. */
export function secretTarget(kind: string, config: Record<string, unknown>): string {
  return kind === "mssql"
    ? [config.server, config.port, config.instance, config.domain, config.user].map((x) => String(x ?? "").toLowerCase()).join("|")
    : [String(config.folder ?? "").toLowerCase().split("\\").slice(0, 4).join("\\"), config.user ?? ""].join("|");
}

export const lockSecrets = (s: Secrets): Promise<string | null> =>
  s.password || s.filePassword ? dpapi("protect", JSON.stringify(s)) : Promise.resolve(null);

/** After a restore on another PC the stored logins cannot be opened: the Admin types them again. */
export async function openSecrets(secret: string | null): Promise<Secrets> {
  if (!secret) return {};
  try { return JSON.parse(await dpapi("unprotect", secret)) as Secrets; }
  catch { throw new AppError("login_needed_again", 409); }
}
