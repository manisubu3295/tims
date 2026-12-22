// Minimal NestJS-on-Fastify API stand-in: /api/v1/health (DB query) and a static page at /.
import "reflect-metadata";
import { readFileSync } from "node:fs";
import { Module, Controller, Get, Header } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import pg from "pg";

const pw = readFileSync("C:/ProgramData/TIMS-Spike/secrets/pg.pw", "utf8").trim();
const pool = new pg.Pool({ host: "127.0.0.1", port: 55432, user: "tims_admin", password: pw, database: "postgres", max: 5 });

class HealthController {
  async health() { const r = await pool.query("SELECT now() AS now, count(*)::int AS n FROM pg_stat_activity"); return { ok: true, ...r.rows[0] }; }
  page() { return `<!doctype html><meta charset="utf-8"><title>TIMS spike</title>
<body style="font-family:system-ui;color:#0B1E3F;margin:40px"><h1>TIMS spike window</h1><p id=s>…</p>
<script>fetch('/api/v1/health').then(r=>r.json()).then(j=>{document.getElementById('s').textContent=JSON.stringify(j)})</script>`; }
}
Controller()(HealthController);
Get("api/v1/health")(HealthController.prototype, "health", Object.getOwnPropertyDescriptor(HealthController.prototype, "health"));
Get()(HealthController.prototype, "page", Object.getOwnPropertyDescriptor(HealthController.prototype, "page"));
Header("Content-Type", "text/html; charset=utf-8")(HealthController.prototype, "page", Object.getOwnPropertyDescriptor(HealthController.prototype, "page"));
class AppModule {}
Module({ controllers: [HealthController] })(AppModule);

const t0 = performance.now();
const app = await NestFactory.create(AppModule, new FastifyAdapter(), { logger: ["error"] });
await app.listen(55480, "127.0.0.1");
console.log(`api ready in ${Math.round(performance.now() - t0)} ms on http://127.0.0.1:55480`);
