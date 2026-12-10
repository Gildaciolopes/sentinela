import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { forbidden } from '../common/api-error.js';
import { CONFIG, type Config } from '../config.js';
import { IS_PUBLIC, SKIP_ORIGIN_CHECK } from './actor.js';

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
  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(Reflector) private readonly reflector: Reflector | null = null,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    // Only a route that is public AND marked (the payment webhook, which has its own secret).
    if (this.reflector) {
      const targets = [context.getHandler(), context.getClass()];
      if (
        this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, targets) &&
        this.reflector.getAllAndOverride<boolean | undefined>(SKIP_ORIGIN_CHECK, targets)
      ) {
        return true;
      }
    }
    const req = context.switchToHttp().getRequest<Request>();
    if (!isAllowedOrigin(req.method, req.headers.origin, this.config.webUrl)) {
      throw forbidden('Bad origin');
    }
    return true;
  }
}
