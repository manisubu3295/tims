import { CanActivate, ExecutionContext, Inject, Injectable, SetMetadata, createParamDecorator } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import type { Permission } from "@tims/domain";
import { AppError } from "../errors";
import { SESSION_COOKIE, SessionService, type SessionUser } from "./session";

const PUBLIC = "tims:public";
const NEEDS = "tims:needs";
const DURING_PASSWORD_CHANGE = "tims:pwchange";

/** No sign-in needed (setup, login, recovery, health). */
export const Public = () => SetMetadata(PUBLIC, true);
/** Every listed permission is required. Checked here, in the API. */
export const Needs = (...p: Permission[]) => SetMetadata(NEEDS, p);
/** Allowed while the user still has to replace a temporary password. */
export const AllowDuringPasswordChange = () => SetMetadata(DURING_PASSWORD_CHANGE, true);

export type AuthedRequest = FastifyRequest & { user?: SessionUser };
export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  ctx.switchToHttp().getRequest<AuthedRequest>().user);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(Reflector) private readonly reflector: Reflector, @Inject(SessionService) private readonly sessions: SessionService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const user = await this.sessions.resolve(req.cookies?.[SESSION_COOKIE]);
    if (user) req.user = user;
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;
    if (!user) throw new AppError("not_signed_in", 401);
    if (user.mustChangePassword && !this.reflector.getAllAndOverride<boolean>(DURING_PASSWORD_CHANGE, targets)) {
      throw new AppError("password_change_required", 403);
    }
    const needs = this.reflector.getAllAndOverride<Permission[]>(NEEDS, targets) ?? [];
    const missing = needs.filter((p) => !user.permissions.includes(p));
    if (missing.length) throw new AppError("not_allowed", 403, { missing });
    return true;
  }
}
