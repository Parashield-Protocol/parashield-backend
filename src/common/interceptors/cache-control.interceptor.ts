/**
 * Cache-Control interceptor for sensitive API responses (#746).
 *
 * Sets `Cache-Control: no-store, private` on responses from sensitive
 * endpoints (auth, claims, policy details) to prevent intermediary
 * caching by proxies/CDNs. Sensitive financial and identity data must
 * never be cached.
 */

import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from "@nestjs/common";
import { Observable } from "rxjs";
import type { Response } from "express";

@Injectable()
export class CacheControlInterceptor implements NestInterceptor {
  private readonly directives = "no-store, private, max-age=0";

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const ctx = context.switchToHttp();
    const res = ctx.getResponse<Response>();

    // Set headers before the handler runs (#1067) so they are present on
    // error responses too (e.g. 403/404), not just successful ones — a
    // `tap()` on the response stream never fires when the handler throws,
    // which would otherwise let intermediary caches store sensitive error
    // bodies for claim/policy reads.
    res.setHeader("Cache-Control", this.directives);
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    return next.handle();
  }
}

/**
 * Factory for the standard sensitive-response cache-control interceptor.
 */
export function sensitiveCacheControl(): CacheControlInterceptor {
  return new CacheControlInterceptor();
}
