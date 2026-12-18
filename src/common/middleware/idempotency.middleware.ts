import { Inject, Injectable, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { buildProblemDetails } from '../errors/problem-details';

// #438 — Idempotency keys prevent duplicate processing of the same request.
// A client that retries a POST (e.g. after a network timeout) sends the same
// Idempotency-Key header; we return the cached response instead of re-running
// the handler. Only applies to mutating methods (POST, PUT, PATCH).
const IDEMPOTENCY_TTL_SECONDS = 86_400; // 24 h — matches typical API conventions
const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

// #484 — per-key lock so concurrent requests with the same key don't both
// run the handler. The lock TTL sits just above the 30 s request timeout
// (see request-timeout.middleware.ts) so a crashed holder can't wedge the
// key forever, and waiters give up slightly before that timeout fires so
// they can answer with a clean 409 instead of a generic timeout.
const IDEMPOTENCY_LOCK_TTL_SECONDS = 35;
const IDEMPOTENCY_WAIT_TIMEOUT_MS = 25_000;
const IDEMPOTENCY_POLL_INTERVAL_MS = 100;

// Compare-and-delete: only the request holding the lock may release it.
const RELEASE_LOCK_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`;

/**
 * IdempotencyMiddleware (#438)
 *
 * Intercepts POST/PUT/PATCH requests that include an `Idempotency-Key` header.
 *
 * First call  — processes normally, caches the response body + status in Redis
 *               for 24 hours under the key `idempotency:{method}:{path}?{query}:{key}`
 *               (the query string is canonicalized — sorted by key — so two
 *               equivalent query-string orderings share one slot).
 * Repeat call — returns the cached response immediately with a
 *               `X-Idempotent-Replayed: true` header so callers can detect it.
 * Concurrent  — (#484) only the request holding the Redis lock
 *               (`SET ... NX EX`) runs the handler; others wait for its cached
 *               response and replay it, or get 409 if it doesn't finish in time.
 *
 * Requests without the header pass through unchanged, so the middleware is
 * completely opt-in and does not affect existing clients.
 *
 * Registered globally through AppModule middleware configuration after body parsers.
 */
@Injectable()
export class IdempotencyMiddleware implements NestMiddleware {
  private readonly logger = new Logger(IdempotencyMiddleware.name);

  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const MUTATING_METHODS = ['POST', 'PUT', 'PATCH'];
    if (!MUTATING_METHODS.includes(req.method)) {
      return next();
    }

    const rawKey = req.headers['idempotency-key'] as string | undefined;
    if (!rawKey) {
      return next();
    }

    // Basic validation — reject keys that are too long or contain newlines
    // (could be used to construct arbitrary Redis keys).
    if (rawKey.length > IDEMPOTENCY_KEY_MAX_LENGTH || /[\r\n]/.test(rawKey)) {
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(400).json(
        buildProblemDetails({
          status: 400,
          errorCode: 'BAD_REQUEST',
          message: 'Invalid Idempotency-Key header value',
          error: 'Invalid Idempotency-Key header value',
          path: req.originalUrl || req.url,
          correlationId: (req.headers['x-correlation-id'] || req.headers['x-request-id']) as string | undefined,
        }),
      );
      return;
    }

    // #996 — include the canonical (sorted) query string so two query-string
    // variants of the same path (e.g. differing ?page=) don't share one
    // idempotency slot and replay the wrong cached body.
    const storeKey = `idempotency:${req.method}:${req.path}${this.canonicalQuerySuffix(req.query)}:${rawKey}`;

    // Guard against calling next() twice if Redis fails after the handler
    // has already been started under the lock.
    let nextCalled = false;
    const nextOnce: NextFunction = (err?: unknown) => {
      if (nextCalled) return;
      nextCalled = true;
      next(err);
    };

    this.handle(storeKey, rawKey, req, res, nextOnce).catch((err: unknown) => {
      // Redis unavailable — fail open (process the request normally) so a
      // Redis outage doesn't take down the API. Log as a warning so ops can
      // detect the degradation.
      this.logger.warn(
        `Idempotency Redis lookup failed for key=${rawKey}: ${err instanceof Error ? err.message : String(err)}. Processing request without idempotency check.`,
      );
      if (!res.headersSent) nextOnce();
    });
  }

  /** Build a sorted, canonical `?key=value&...` suffix from req.query (empty string if none). */
  private canonicalQuerySuffix(query: Request['query']): string {
    if (!query || typeof query !== 'object') return '';
    const keys = Object.keys(query as Record<string, unknown>).sort();
    if (keys.length === 0) return '';

    const params = new URLSearchParams();
    for (const key of keys) {
      const value = (query as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const v of value) params.append(key, String(v));
      } else {
        params.append(key, String(value));
      }
    }
    return `?${params.toString()}`;
  }

  /**
   * #484 — replay a cached response if one exists; otherwise take the
   * per-key lock and run the handler. A concurrent request that loses the
   * lock race polls until the winner's response is cached (and replays it),
   * the winner releases the lock without caching (non-2xx — we then retry
   * acquiring the lock and run the handler ourselves), or the wait times out.
   */
  private async handle(storeKey: string, rawKey: string, req: Request, res: Response, next: NextFunction): Promise<void> {
    const lockKey = `${storeKey}:lock`;
    const lockToken = randomUUID();
    const deadline = Date.now() + IDEMPOTENCY_WAIT_TIMEOUT_MS;

    for (;;) {
      if (await this.replayCached(storeKey, rawKey, res)) return;

      const acquired = await this.redis.set(lockKey, lockToken, 'EX', IDEMPOTENCY_LOCK_TTL_SECONDS, 'NX');
      if (acquired === 'OK') {
        // Another request may have cached its response between our cache
        // read and lock acquisition — re-check so we never run the handler
        // twice for a key that has already completed.
        if (await this.replayCached(storeKey, rawKey, res)) {
          await this.releaseLock(lockKey, lockToken, rawKey);
          return;
        }
        this.runWithLock(storeKey, lockKey, lockToken, rawKey, res, next);
        return;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        this.sendConflictResponse(rawKey, req, res);
        return;
      }

      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(IDEMPOTENCY_POLL_INTERVAL_MS, remainingMs)),
      );

      if (Date.now() >= deadline) {
        if (await this.replayCached(storeKey, rawKey, res)) return;
        this.sendConflictResponse(rawKey, req, res);
        return;
      }
    }
  }

  private sendConflictResponse(rawKey: string, req: Request, res: Response): void {
    this.logger.warn(`Timed out waiting for in-flight request with idempotency key=${rawKey}`);
    res.setHeader('Content-Type', 'application/problem+json');
    res.status(409).json(
      buildProblemDetails({
        status: 409,
        errorCode: 'IDEMPOTENCY_CONFLICT',
        message: 'A request with this Idempotency-Key is still being processed. Retry later.',
        error: 'A request with this Idempotency-Key is still being processed. Retry later.',
        path: req.originalUrl || req.url,
        correlationId: (req.headers['x-correlation-id'] || req.headers['x-request-id']) as string | undefined,
      }),
    );
  }

  /** Send the cached response for `storeKey` if present. Returns true if replayed. */
  private async replayCached(storeKey: string, rawKey: string, res: Response): Promise<boolean> {
    const cached = await this.redis.get(storeKey);
    if (!cached) return false;

    const entry = this.parseCachedEntry(cached);
    if (!entry) {
      // #736 — corrupted cache entry: treat as a cache miss and delete it so
      // the next request can run the handler and store a fresh response.
      this.logger.warn(`Discarding corrupted cached idempotency entry for key=${rawKey}`);
      await this.redis.del(storeKey).catch((err: unknown) =>
        this.logger.warn(
          `Failed to delete corrupted idempotency entry for key=${rawKey}: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return false;
    }

    this.logger.debug(`Replaying idempotent response for key=${rawKey}`);
    res.setHeader('X-Idempotent-Replayed', 'true');
    // #995 — a body cached from res.send() may be a plain string; replay it
    // the same way so we don't change its Content-Type to JSON.
    if (typeof entry.body === 'string') {
      res.status(entry.status).send(entry.body);
    } else {
      res.status(entry.status).json(entry.body);
    }
    return true;
  }

  /** Parse and shape-check a cached entry. Returns null for invalid JSON or an unexpected shape. */
  private parseCachedEntry(cached: string): { status: number; body: unknown } | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cached);
    } catch {
      return null;
    }
    if (typeof parsed !== 'object' || parsed === null || !('body' in parsed)) return null;
    const { status, body } = parsed as { status: unknown; body: unknown };
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return null;
    return { status, body };
  }

  private runWithLock(
    storeKey: string,
    lockKey: string,
    lockToken: string,
    rawKey: string,
    res: Response,
    next: NextFunction,
  ): void {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void this.releaseLock(lockKey, lockToken, rawKey);
    };

    // Intercept the response so we can cache it before it is sent. The lock
    // is released only after the cache write settles, so waiters polling for
    // the cached entry never observe "no lock and no cache" for a success.
    // #995 — res.send is wrapped the same way as res.json so handlers that
    // call res.send(...) directly (e.g. with a pre-stringified body) are
    // cached too, instead of silently bypassing the cache on every retry.
    const cacheAndForward = (body: unknown, originalFn: (body: unknown) => Response): Response => {
      // Only cache successful responses (2xx) to avoid caching transient errors.
      if (res.statusCode >= 200 && res.statusCode < 300 && !released) {
        released = true;
        const entry = JSON.stringify({ status: res.statusCode, body });
        this.redis
          .set(storeKey, entry, 'EX', IDEMPOTENCY_TTL_SECONDS)
          .catch((err: unknown) =>
            this.logger.warn(
              `Failed to store idempotency key=${rawKey}: ${err instanceof Error ? err.message : String(err)}`,
            ),
          )
          .finally(() => this.releaseLock(lockKey, lockToken, rawKey));
      }
      return originalFn(body);
    };

    const originalJson = res.json.bind(res);
    res.json = (body: unknown) => cacheAndForward(body, originalJson);

    const originalSend = res.send.bind(res);
    res.send = (body: unknown) => cacheAndForward(body, originalSend);

    // Non-JSON, non-2xx, or aborted responses: release the lock so a retry
    // (or a waiting concurrent request) can proceed.
    res.on('finish', release);
    res.on('close', release);

    next();
  }

  /** Delete the lock only if we still own it (it may have expired and been re-acquired). */
  private async releaseLock(lockKey: string, lockToken: string, rawKey: string): Promise<void> {
    try {
      await this.redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, lockToken);
    } catch (err) {
      this.logger.warn(
        `Failed to release idempotency lock for key=${rawKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
function sanitizeConnectionError(error: unknown): string {
  const rawMessage =
    error instanceof Error ? error.message : String(error ?? '');

  return (
    rawMessage
      // Redact credentials in connection URIs: scheme://user:pass@host -> scheme://[REDACTED]@host
      .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/g, '$1[REDACTED]@')
      // Redact user:pass@ fragments without a scheme
      .replace(/(^|[\s'"])([^:@\s/]+):([^@\s/]+)@/g, '$1[REDACTED]@')
      // Redact PostgreSQL `for user "<name>"` / `for user '<name>'`
      .replace(/\b(for\s+user\s+)(["'])([^"']+)\2/gi, '$1$2[REDACTED]$2')
      // Redact `user="<name>"` or `user=<name>` key-value forms
      .replace(/\b(user=)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
  );
}