import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { forbidden } from '../common/api-error.js';
import { CONFIG, type Config } from '../config.js';

/** Pure rule: safe methods pass; anything else needs `Origin` to be exactly the web origin. */
export function isAllowedOrigin(
  method: string,
  origin: string | undefined,
  webUrl: string,
): boolean {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  return origin === webUrl;
}

/**
 * Global guard against cross-site writes (login CSRF, forced actions). The web proxy forwards the
 * browser's own `Origin`; server-side callers use GET only. `/api/auth/*` is handled by Better
 * Auth before Nest and has its own trusted-origin check.
 */
@Injectable()
export class OriginGuard implements CanActivate {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (!isAllowedOrigin(req.method, req.headers.origin, this.config.webUrl)) {
      throw forbidden('Bad origin');
    }
    return true;
  }
}
