import { Body, Controller, Delete, HttpCode, Inject, Param, Post, Query, Req } from "@nestjs/common";
import type { FastifyRequest } from "fastify";
import type { Readable } from "node:stream";
import { z } from "zod";
import { AppError, parse } from "../errors";
import { CurrentUser, Needs } from "../auth/guard";
import type { SessionUser } from "../auth/session";
import { auditSql } from "../audit.service";
import { PG_POOL } from "../tokens";
import type { Pool } from "pg";
import { UploadsService } from "./uploads.service";

const Id = z.uuid();
const Bytes = z.string().regex(/^\d{1,12}$/).transform(Number);
const fileName = (req: FastifyRequest) => { try { return decodeURIComponent(String(req.headers["x-file-name"] ?? "file")); } catch { return "file"; } };

/** Upload file: choose file, match columns, check, import. Works with every automatic source off or broken. */
@Controller("uploads")
export class UploadsController {
  constructor(@Inject(UploadsService) private readonly uploads: UploadsService, @Inject(PG_POOL) private readonly pool: Pool) {}

  /** Body: the file itself (application/octet-stream). Header x-file-name: the file name, URI-encoded. */
  @Post() @Needs("punches.import") @HttpCode(201)
  async create(@CurrentUser() me: SessionUser, @Req() req: FastifyRequest, @Query("sourceId") sourceId: string | undefined) {
    if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) throw new AppError("validation_failed", 415, [{ field: "file", problem: "octet_stream_required" }]);
    return this.stored(me, await this.uploads.store(me, req.body as Readable, fileName(req)), sourceId);
  }

  /** A large file in parts: begin, then each part at its offset, then finish. */
  @Post("parts") @Needs("punches.import") @HttpCode(201)
  begin(@CurrentUser() me: SessionUser) { return this.uploads.begin(me); }

  @Post("parts/:id") @Needs("punches.import") @HttpCode(200)
  part(@CurrentUser() me: SessionUser, @Param("id") id: string, @Req() req: FastifyRequest, @Query("offset") offset: string) {
    if (!String(req.headers["content-type"] ?? "").startsWith("application/octet-stream")) throw new AppError("validation_failed", 415, [{ field: "file", problem: "octet_stream_required" }]);
    return this.uploads.part(me, parse(Id, id), parse(Bytes, offset), req.body as Readable);
  }

  @Post("parts/:id/finish") @Needs("punches.import") @HttpCode(201)
  async finish(@CurrentUser() me: SessionUser, @Param("id") id: string, @Req() req: FastifyRequest, @Query("size") size: string, @Query("sourceId") sourceId: string | undefined) {
    return this.stored(me, await this.uploads.finish(me, parse(Id, id), parse(Bytes, size), fileName(req)), sourceId);
  }

  private async stored(me: SessionUser, u: Awaited<ReturnType<UploadsService["store"]>>, sourceId: string | undefined) {
    if (!sourceId) return { upload: { id: u.id, fileName: u.file_name, size: Number(u.file_size) }, inspect: null };
    return this.inspectOrProblem(me, u.id, { sourceId });
  }

  /** Look at the file again: with the client's password, another sheet/table, or the header switched. */
  @Post(":id/inspect") @Needs("punches.import") @HttpCode(200)
  inspect(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    return this.inspectOrProblem(me, parse(Id, id), body);
  }

  /** Counts, coverage, machines, matching and 50 sample rows for the chosen range. Changes nothing. */
  @Post(":id/preview") @Needs("punches.import") @HttpCode(200)
  preview(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    return this.uploads.preview(me, parse(Id, id), body);
  }

  /** One transaction: all of it lands or none of it does. */
  @Post(":id/import") @Needs("punches.import") @HttpCode(200)
  import(@CurrentUser() me: SessionUser, @Param("id") id: string, @Body() body: unknown) {
    return this.uploads.import(me, parse(Id, id), body);
  }

  @Delete(":id") @Needs("punches.import") @HttpCode(200)
  async discard(@CurrentUser() me: SessionUser, @Param("id") id: string) {
    const uid = parse(Id, id);
    await this.uploads.discard(me, uid);
    await auditSql(this.pool, "upload.discarded", me, { type: "upload", id: uid });
    return { ok: true };
  }

  /** A file the reader cannot open yet (password, damaged, wrong type) still has an upload id, so the user can fix it. */
  private async inspectOrProblem(me: SessionUser, id: string, body: unknown) {
    try { return await this.uploads.inspect(me, id, body); }
    catch (e) {
      if (e instanceof AppError && e.status === 422) {
        return { upload: { id }, inspect: null, problem: { code: e.code, details: e.details } };
      }
      throw e;
    }
  }
}
