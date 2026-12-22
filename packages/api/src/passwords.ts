import { randomBytes, scrypt, timingSafeEqual, createHash } from "node:crypto";
import { formatRecoveryCode, normaliseRecoveryCode } from "@tims/domain";

// scrypt (RFC 7914): a standard, slow, memory-hard algorithm built into Node, so no native add-on to ship.
// N=2^15, r=8, p=1 uses 32 MB per hash.
const N = 2 ** 15, R = 8, P = 1, KEYLEN = 32, MAXMEM = 64 * 1024 * 1024;

function scryptAsync(pw: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((res, rej) =>
    scrypt(pw.normalize("NFKC"), salt, KEYLEN, { N: n, r, p, maxmem: MAXMEM }, (e, k) => (e ? rej(e) : res(k))));
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, N, R, P);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, key] = stored.split("$");
  if (alg !== "scrypt" || !n || !r || !p || !salt || !key) return false;
  const expected = Buffer.from(key, "base64url");
  const got = await scryptAsync(pw, Buffer.from(salt, "base64url"), Number(n), Number(r), Number(p));
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** A real hash of a random password, used to spend the same time when the username does not exist. */
let dummy: Promise<string> | null = null;
export function dummyHash(): Promise<string> { return (dummy ??= hashPassword(randomBytes(16).toString("hex"))); }

export function newRecoveryCode(): string { return formatRecoveryCode(randomBytes(25)); }
export function hashRecoveryCode(code: string): Promise<string> { return hashPassword(normaliseRecoveryCode(code)); }
export function verifyRecoveryCode(code: string, stored: string): Promise<boolean> {
  return verifyPassword(normaliseRecoveryCode(code), stored);
}

/** A readable temporary password for an Admin reset; the user must change it at next sign-in. */
export function temporaryPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) { s += alphabet[b[i]! % alphabet.length]; if (i === 3 || i === 7) s += "-"; }
  return s;
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
