// Summarise heartbeat.jsonl: uptime span, restarts, gaps > 30 s, memory first vs last hour, DB checks.
import { readFileSync } from "node:fs";
const lines = readFileSync(process.argv[2], "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
const beats = lines.filter((l) => l.event === "beat");
const starts = lines.filter((l) => l.event === "start");
const gaps = [];
for (let i = 1; i < lines.length; i++) {
  const g = (Date.parse(lines[i].t) - Date.parse(lines[i - 1].t)) / 1000;
  if (g > 30) gaps.push({ from: lines[i - 1].t, seconds: Math.round(g) });
}
const span = (Date.parse(lines.at(-1).t) - Date.parse(lines[0].t)) / 3600000;
const hour = (from) => beats.filter((b) => Math.abs(Date.parse(b.t) - from) < 3600000);
const avg = (a) => (a.length ? +(a.reduce((s, b) => s + b.rssMB, 0) / a.length).toFixed(1) : null);
const firstHour = hour(Date.parse(beats[0].t) + 1800000), lastHour = hour(Date.parse(beats.at(-1).t) - 1800000);
const db = beats.filter((b) => b.db);
console.log(JSON.stringify({
  hoursCovered: +span.toFixed(2), beats: beats.length, starts: starts.length,
  runsAs: [...new Set(starts.map((s) => s.user))],
  gapsOver30s: gaps, rssMB: { firstHour: avg(firstHour), lastHour: avg(lastHour), max: Math.max(...beats.map((b) => b.rssMB)) },
  dbChecks: { total: db.length, ok: db.filter((b) => b.db === "ok").length },
  pass24h: span >= 24,
}, null, 2));
