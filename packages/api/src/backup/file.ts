import { createCipheriv, createDecipheriv, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { Transform, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AppError } from "../errors";

/**
 * A backup file: "TIMSBK1\n", header length (4 bytes), header (JSON), the encrypted pg_dump, and a 16-byte seal.
 * AES-256-GCM: a changed or cut-off file fails its seal, header included. The key comes from the Admin's password (scrypt).
 */
const MAGIC = Buffer.from("TIMSBK1\n");
const TAG = 16;
export const KDF = { N: 65536, r: 8, p: 1 } as const;

export type BackupKind = "nightly" | "manual" | "before_restore";
export interface BackupHeader { created: string; version: string; kind: BackupKind; salt: string; iv: string; check: string; kdf: { N: number; r: number; p: number } }

export function deriveKey(password: string, salt: Buffer, kdf: BackupHeader["kdf"] = KDF): Promise<Buffer> {
  return new Promise((ok, no) => scrypt(password.normalize("NFC"), salt, 32, { ...kdf, maxmem: 256 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k))));
}
/** Lets us say "wrong password" instead of "damaged file". */
const keyCheck = (key: Buffer) => createHmac("sha256", key).update("tims-backup-key").digest().subarray(0, 16);
export const keyFits = (key: Buffer, h: BackupHeader) => { const c = Buffer.from(h.check, "base64"); return c.length === 16 && timingSafeEqual(c, keyCheck(key)); };

export async function writeBackup(file: string, source: Readable, key: Buffer, salt: Buffer, meta: { created: Date; version: string; kind: BackupKind }) {
  const iv = randomBytes(12);
  const header: BackupHeader = { created: meta.created.toISOString(), version: meta.version, kind: meta.kind, salt: salt.toString("base64"), iv: iv.toString("base64"), check: keyCheck(key).toString("base64"), kdf: KDF };
  const json = Buffer.from(JSON.stringify(header)), len = Buffer.alloc(4);
  len.writeUInt32BE(json.length);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(json);
  const seal = new Transform({
    transform(chunk, _e, cb) { cb(null, c.update(chunk)); },
    flush(cb) { try { this.push(c.final()); this.push(c.getAuthTag()); cb(); } catch (e) { cb(e as Error); } },
  });
  const part = `${file}.part`;
  try {
    const out = createWriteStream(part, { flags: "wx", flush: true });
    out.write(Buffer.concat([MAGIC, len, json]));
    await pipeline(source, seal, out);
    await rename(part, file);
  } catch (e) { await rm(part, { force: true }).catch(() => {}); throw e; }
}

export async function readHeader(file: string): Promise<{ header: BackupHeader; aad: Buffer; start: number; size: number }> {
  const f = await open(file, "r");
  try {
    const { size } = await f.stat();
    const head = Buffer.alloc(12);
    const { bytesRead } = await f.read(head, 0, 12, 0);
    const n = bytesRead === 12 ? head.readUInt32BE(8) : 0;
    if (!head.subarray(0, 8).equals(MAGIC) || n < 2 || n > 4096 || size < 12 + n + TAG) throw new AppError("backup_not_ours", 400);
    const aad = Buffer.alloc(n);
    await f.read(aad, 0, n, 12);
    let h: BackupHeader;
    try { h = JSON.parse(aad.toString("utf8")) as BackupHeader; } catch { throw new AppError("backup_damaged", 400); }
    const k = h.kdf;
    // limits, so a doctored header cannot make this PC use up its memory
    if (!k || !(k.N >= 16384 && k.N <= 131072) || !(k.r >= 1 && k.r <= 8) || k.p !== 1 || typeof h.salt !== "string" || typeof h.iv !== "string" || typeof h.check !== "string") throw new AppError("backup_damaged", 400);
    return { header: h, aad, start: 12 + n, size };
  } finally { await f.close(); }
}

/** Decrypts into `to`. The seal is only known at the end, so callers check the whole file with `checkSeal` before trusting any of it. */
export async function decryptTo(file: string, key: Buffer, to: Writable): Promise<void> {
  const { header, aad, start, size } = await readHeader(file);
  if (!keyFits(key, header)) throw new AppError("backup_wrong_password", 400);
  const f = await open(file, "r"), tag = Buffer.alloc(TAG);
  try { await f.read(tag, 0, TAG, size - TAG); } finally { await f.close(); }
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(header.iv, "base64"), { authTagLength: TAG });
  d.setAAD(aad); d.setAuthTag(tag);
  let sealed = true;
  const plain = new Transform({
    transform(chunk, _e, cb) { cb(null, d.update(chunk)); },
    flush(cb) { try { this.push(d.final()); cb(); } catch { sealed = false; cb(new Error("seal")); } },
  });
  try {
    if (size - TAG > start) await pipeline(createReadStream(file, { start, end: size - TAG - 1 }), plain, to);
    else throw new Error("empty");
  } catch (e) { if (!sealed || (e as Error).message === "empty") throw new AppError("backup_damaged", 400); throw e; }
}
export const checkSeal = (file: string, key: Buffer) => decryptTo(file, key, new Writable({ write(_c, _e, cb) { cb(); } }));
export const sizeOf = async (file: string) => (await stat(file)).size;
