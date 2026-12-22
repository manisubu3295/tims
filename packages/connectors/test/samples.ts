import { existsSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const repo = join(__dirname, "..", "..", "..");
export const SAMPLE_DIR = join(repo, ".dev", "sample");
const generator = join(repo, "tools", "sample-data", "generate.mjs");

/** Invented sample files (tools/sample-data). Regenerated when the generator is newer than the files. */
export function samples() {
  const exp = join(SAMPLE_DIR, "expected.json");
  if (!existsSync(exp) || statSync(generator).mtimeMs > statSync(exp).mtimeMs) {
    execFileSync(process.execPath, [generator, SAMPLE_DIR], { stdio: "pipe" });
  }
  return { dir: SAMPLE_DIR, file: (n: string) => join(SAMPLE_DIR, n), expected: JSON.parse(readFileSync(exp, "utf8")) };
}
