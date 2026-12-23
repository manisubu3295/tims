// Runs inside a worker thread: a damaged or hostile file can only crash or exhaust this worker, never the API.
import { parentPort, workerData } from "node:worker_threads";
import { inspectFile, parseFile, readRows } from "./files";
import { ConnectorError } from "./types";
import type { WorkerJob } from "./isolated";

async function run(job: WorkerJob) {
  if (job.op === "rows") return readRows(job.path, job.fileName, job.options);
  return job.op === "inspect"
    ? inspectFile(job.path, job.fileName, job.options)
    : parseFile(job.path, job.fileName, job.options);
}

run(workerData as WorkerJob).then(
  (result) => parentPort!.postMessage({ ok: true, result }),
  (e: unknown) => parentPort!.postMessage(e instanceof ConnectorError
    ? { ok: false, code: e.code, details: e.details }
    : { ok: false, code: "parse_failed", details: { reason: String((e as Error)?.message ?? e).slice(0, 300) } }),
);
