import {
  ArgumentsHost, CanActivate, Catch, ExceptionFilter, ExecutionContext, HttpException, Inject, Injectable,
  SetMetadata, createParamDecorator, Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import * as jwt from 'jsonwebtoken';
import { z } from 'zod';
import { CONFIG, Config } from '../config';
import { Db } from '../db';

export type Role = 'customer' | 'super_admin' | 'rider' | 'packer';
export interface Actor { id: string; sessionId: string; roles: Role[] }

/** Error with a stable machine code the Flutter app can switch on. */
export class ApiError extends HttpException {
  constructor(status: number, code: string, message: string, details?: unknown) {
    super({ error: { code, message, ...(details === undefined ? {} : { details }) } }, status);
  }
}
export const badRequest = (code: string, message: string, details?: unknown) => new ApiError(400, code, message, details);
export const unauthorized = (message = 'Please sign in again.') => new ApiError(401, 'unauthorized', message);
export const forbidden = (message = 'You do not have access to this.') => new ApiError(403, 'forbidden', message);
export const notFound = (message = 'Not found.') => new ApiError(404, 'not_found', message);
export const conflict = (code: string, message: string, details?: unknown) => new ApiError(409, code, message, details);

/** Validates request input; unknown fields are rejected so typos never pass silently. */
export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value ?? {});
  if (r.success) return r.data;
  throw badRequest('invalid_input', 'Some fields are missing or invalid.',
    r.error.issues.map((i) => ({ field: i.path.join('.'), problem: i.message })));
}
export const uuid = z.string().uuid();
export const idParam = (v: string) => parse(uuid, v);

export const ROLES_KEY = 'roles';
export const PUBLIC_KEY = 'public';
/** Restricts a controller or handler to accounts holding one of these roles. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
/** Marks a handler as reachable without signing in. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);
/** Like Public, but attaches the signed-in account when a valid token is sent. */
export const OptionalAuth = () => SetMetadata(PUBLIC_KEY, 'optional');
export const CurrentActor = createParamDecorator((_d: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest().actor as Actor | undefined);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    const mode = this.reflector.getAllAndOverride<true | 'optional' | undefined>(PUBLIC_KEY, targets);
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, targets);
    const req = ctx.switchToHttp().getRequest<Request & { actor?: Actor }>();
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (mode === true) return true;
    if (!token) {
      if (mode === 'optional') return true;
      throw unauthorized();
    }
    let claims: { sub?: string; sid?: string };
    try {
      claims = jwt.verify(token, this.config.jwtSecret, { algorithms: ['HS256'] }) as typeof claims;
    } catch {
      throw unauthorized();
    }
    if (!claims.sub || !claims.sid) throw unauthorized();
    // Roles, account status and session revocation are read from the database on every request,
    // so a blocked account or a signed-out session stops working immediately.
    const row = await this.db.one<{ roles: Role[] }>(
      `SELECT COALESCE(array_agg(r.role_code) FILTER (WHERE r.role_code IS NOT NULL), '{}')::text[] AS roles
         FROM accounts a JOIN auth_sessions s ON s.account_id = a.id
         LEFT JOIN account_roles r ON r.account_id = a.id
        WHERE a.id = $1 AND s.id = $2 AND a.active AND s.revoked_at IS NULL AND s.expires_at > now()
        GROUP BY a.id`, [claims.sub, claims.sid]);
    if (!row) throw unauthorized();
    req.actor = { id: claims.sub, sessionId: claims.sid, roles: row.roles };
    // A handler with no @Roles() only needs a signed-in account.
    if (roles && roles.length > 0 && !roles.some((r) => row.roles.includes(r))) throw forbidden();
    return true;
  }
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Error');
  catch(err: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) return;
    if (err instanceof ApiError) return void res.status(err.getStatus()).json(err.getResponse());
    if (err instanceof HttpException) {
      const status = err.getStatus();
      const code = status === 404 ? 'not_found' : status === 413 ? 'file_too_large' : status === 400 ? 'invalid_input' : 'request_failed';
      return void res.status(status).json({ error: { code, message: status === 404 ? 'Not found.' : err.message } });
    }
    const e = err as { code?: string; type?: string; status?: number };
    if (e?.code === 'LIMIT_FILE_SIZE') return void res.status(413).json({ error: { code: 'file_too_large', message: 'The file is too large.' } });
    if (e?.type === 'entity.parse.failed' || e?.type === 'entity.too.large') return void res.status(e.status ?? 400).json({ error: { code: 'invalid_input', message: 'The request body could not be read.' } });
    // Internal details stay in the server log; the caller only sees a generic message.
    this.log.error(err instanceof Error ? err.stack ?? err.message : String(err));
    res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong. Please try again.' } });
  }
}

/** Indian mobile numbers may be typed as 10 digits; everything is stored as E.164. */
export function normalisePhone(input: string): string {
  const digits = input.replace(/[\s\-()]/g, '');
  if (/^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (/^\+[1-9]\d{7,14}$/.test(digits)) return digits;
  throw badRequest('invalid_phone', 'Enter a valid mobile number.');
}
export const phoneSchema = z.string().min(8).max(20);
export const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
