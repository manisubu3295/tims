import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { Container, InspectResult, ParseResult, ReadOptions } from "./types";
import { ConnectorError } from "./types";

export type WorkerJob = { op: "inspect" | "parse" | "rows"; path: string; fileName: string; options: ReadOptions };

// compiled worker next to this file; from source (tests) use the built copy
const WORKER = existsSync(join(__dirname, "worker.js")) ? join(__dirname, "worker.js") : join(__dirname, "..", "dist", "worker.js");

export interface Limits { timeoutMs: number; maxMemoryMb: number }
export const DEFAULT_LIMITS: Limits = { timeoutMs: 180_000, maxMemoryMb: 1024 };

function runWorker<T>(job: WorkerJob, limits: Limits): Promise<T> {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, {
      workerData: job,
      resourceLimits: { maxOldGenerationSizeMb: limits.maxMemoryMb, maxYoungGenerationSizeMb: 64 },
      stdout: true, stderr: true, // keep a crashing parser's output out of the service log
    });
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const timer = setTimeout(() => done(() => { void w.terminate(); reject(new ConnectorError("parse_timeout", { seconds: limits.timeoutMs / 1000 })); }), limits.timeoutMs);
    w.once("message", (m: { ok: true; result: T } | { ok: false; code: ConnectorError["code"]; details?: unknown }) =>
      done(() => { void w.terminate(); m.ok ? resolve(m.result) : reject(new ConnectorError(m.code, m.details)); }));
    w.once("error", (e: Error & { code?: string }) => done(() => reject(e.code === "ERR_WORKER_OUT_OF_MEMORY"
      ? new ConnectorError("parse_memory", { mb: limits.maxMemoryMb })
      : new ConnectorError("parse_failed", { reason: String(e.message).slice(0, 300) }))));
    w.once("exit", (code) => done(() => reject(new ConnectorError("parse_failed", { exitCode: code }))));
  });
}

/** Look at a file in an isolated worker with time and memory limits. */
export function inspectIsolated(path: string, fileName: string, options: ReadOptions = {}, limits = DEFAULT_LIMITS) {
  return runWorker<InspectResult>({ op: "inspect", path, fileName, options }, limits);
}
/** Read a list (employees) in an isolated worker. */
export function rowsIsolated(path: string, fileName: string, options: ReadOptions = {}, limits = DEFAULT_LIMITS) {
  return runWorker<{ rows: string[][]; containers: Container[]; container: string | null }>({ op: "rows", path, fileName, options }, limits);
}
/** Read a whole file into punches in an isolated worker with time and memory limits. */
export function parseIsolated(path: string, fileName: string, options: ReadOptions = {}, limits = DEFAULT_LIMITS) {
  return runWorker<ParseResult>({ op: "parse", path, fileName, options }, limits);
}
