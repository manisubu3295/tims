import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { NoPeriod } from "@tims/domain";

/**
 * Errors carry a stable code. The interface turns the code into plain words in the user's language;
 * technical detail goes behind "Show details" and never includes passwords.
 */
export class AppError extends Error {
  constructor(public readonly code: string, public readonly status = 400, public readonly details?: unknown) {
    super(code);
  }
}

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    throw new AppError("validation_failed", 400,
      r.error.issues.map((i) => ({ field: i.path.join("."), problem: i.code, message: i.message })));
  }
  return r.data;
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, details: err.details } });
    }
    if (err instanceof NoPeriod) return reply.status(409).send({ error: { code: "no_pay_period" } });
    if (err instanceof HttpException) {
      const status = err.getStatus();
      const code = status === 404 ? "not_found" : status === 401 ? "not_signed_in" : status === 403 ? "not_allowed" : "request_failed";
      return reply.status(status).send({ error: { code, details: err.message } });
    }
    // Unexpected: log the stack, show a general message with a reference the user can quote.
    const ref = randomBytes(4).toString("hex").toUpperCase();
    console.error(`[error ${ref}]`, err);
    return reply.status(500).send({ error: { code: "unexpected", details: { reference: ref } } });
  }
}
