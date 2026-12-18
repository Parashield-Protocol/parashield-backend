import { Injectable, Inject, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { Keypair } from '@stellar/stellar-sdk';
import type Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { buildProblemDetails } from '../common/errors/problem-details';

/**
 * AuthMiddleware — verifies a Stellar wallet signature on incoming requests.
 *
 * Expects three headers:
 *  - x-wallet-address: The Stellar public key (G...)
 *  - x-wallet-message: The message that was signed (must match a stored server-issued nonce)
 *  - x-wallet-signature: Base64-encoded signature of the message
 *
 * The middleware validates that x-wallet-message matches a stored, unexpired
 * AuthChallenge nonce for the given wallet address, then invalidates the nonce
 * after a successful authentication (one-time use).
 *
 * If all headers are present, the nonce is valid, and the signature verifies,
 * the wallet address is attached to req['wallet'] for downstream use.
 * If headers are absent, the request proceeds unauthenticated.
 * If headers are present but invalid, 401 is returned.
 */
@Injectable()
export class AuthMiddleware implements NestMiddleware {
  private readonly logger = new Logger(AuthMiddleware.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
  ) {}

  /** #572 — 401 responses must never be cached or replayed. */
  private unauthorized(res: Response, body: { statusCode: number; message: string }): void {
    res.setHeader('Cache-Control', 'no-store, no-cache');
    res.setHeader('Content-Type', 'application/problem+json');
    res.status(401).json(buildProblemDetails({
      status: 401,
      message: body.message,
      error: body.message,
    }));
  }


  /** Truncate a wallet address to first 8 + last 4 characters for safe logging. */
  private truncateAddress(address: string): string {
    if (address.length <= 12) return address;
    return `${address.slice(0, 8)}...${address.slice(-4)}`;
  }

  /** #742 — detect infrastructure errors (connection refused, timeout, DNS) vs auth errors. */
  private isInfrastructureError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    return /ECONNREFUSED|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|connection|timeout|unavailable/i.test(message);
  }

  /**
   * #1084 — atomically get-and-delete the Redis nonce so two concurrent
   * requests with the same signed headers cannot both pass verification
   * before either consumes it. Mirrors AuthController#consumeNonce.
   * Uses Redis GETDEL (Redis >= 6.2) or an atomic Lua script fallback.
   */
  private async consumeRedisNonce(address: string): Promise<string | null> {
    const key = `auth:nonce:${address}`;
    try {
      if (typeof this.redis.getdel === 'function') {
        const val = await this.redis.getdel(key);
        if (val !== undefined && val !== null) return val;
        return null;
      }
    } catch {
      // Fall through to Lua fallback if GETDEL is not supported.
    }

    const lua = `
      local val = redis.call('GET', KEYS[1])
      if val then
        redis.call('DEL', KEYS[1])
      end
      return val
    `;
    try {
      const res = await this.redis.eval(lua, 1, key);
      return (res as string | null) ?? null;
    } catch {
      return null;
    }
  }

  async use(req: Request & { wallet?: string }, res: Response, next: NextFunction): Promise<void> {
    const address   = req.headers['x-wallet-address'] as string | undefined;
    const signature = req.headers['x-wallet-signature'] as string | undefined;
    const message   = req.headers['x-wallet-message'] as string | undefined;
    const authHeader = req.headers['authorization'] as string | undefined;

    // #733 — Validate JWT Authorization header format before processing.
    // Malformed headers (wrong scheme, missing Bearer prefix, empty token)
    // must return 401, not cause unhandled errors downstream.
    if (authHeader !== undefined) {
      const parts = authHeader.split(' ');
      if (parts.length !== 2 || parts[0] !== 'Bearer' || parts[1].length === 0) {
        this.logger.warn('Malformed Authorization header received: missing Bearer prefix or empty token');
        this.unauthorized(res, {
          statusCode: 401,
          message: 'Malformed Authorization header. Expected format: Bearer <token>',
        });
        return;
      }
    }

    // If no auth headers present, pass through as anonymous request
    if (!address && !signature && !message) {
      return next();
    }

    // If some but not all headers are present, reject
    if (!address || !signature || !message) {
      this.logger.warn('Partial wallet auth headers received');
      this.unauthorized(res, {
        statusCode: 401,
        message:    'Missing wallet auth headers: x-wallet-address, x-wallet-signature, x-wallet-message all required',
      });
      return;
    }

    // #818 — An S-prefixed value is a secret seed, not an address. Reject it
    // before anything else touches it, and never log it, not even truncated.
    if (/^S[A-Z2-7]{55}$/.test(address)) {
      this.logger.warn('Header-auth rejected: a secret key was sent in x-wallet-address');
      this.unauthorized(res, {
        statusCode: 401,
        message:    'Do not send secret keys in request headers. x-wallet-address must be your public key (starts with G).',
      });
      return;
    }

    // #562 — Validate Stellar address format before hitting the database.
    // A malformed address will never match a challenge, so the DB lookup is
    // pure waste. Stellar public keys are base32-encoded 56-character strings
    // starting with G.
    if (!/^G[A-Z2-7]{55}$/.test(address)) {
      this.logger.warn(`Header-auth rejected: invalid wallet address format "${this.truncateAddress(address)}"`);
      this.unauthorized(res, {
        statusCode: 401,
        message:    'Invalid wallet address format. Must be a 56-character Stellar public key starting with G.',
      });
      return;
    }

    // Verify the message matches a stored, unexpired server-issued challenge.
    // #969 — Redis (`auth:nonce:`) is the authoritative nonce store (the same
    // key /auth/login consumes); the DB row is only a fallback mirror.
    // #1084 — consume (not just read) the nonce from whichever store has it,
    // atomically, so a concurrent duplicate request cannot also observe it.
    let challenge: { nonce: string; expiresAt: Date | null } | null = null;
    let fromRedis = false;
    try {
      const redisNonce = await this.consumeRedisNonce(address);
      if (redisNonce) {
        // Redis TTL already guarantees the nonce has not expired.
        challenge = { nonce: redisNonce, expiresAt: null };
        fromRedis = true;
      } else {
        challenge = await this.prisma.authChallenge.delete({
          where:  { walletAddress: address },
          select: { nonce: true, expiresAt: true },
        }).catch(() => null);
      }
    } catch (err) {
      // #742 — distinguish infrastructure failures (network partition, DB/Redis
      // outage) from auth failures. Infrastructure errors get 503 so clients
      // know to retry; auth errors get 401.
      const isInfraError = this.isInfrastructureError(err);
      if (isInfraError) {
        this.logger.error(`Infrastructure error during token verification for ${this.truncateAddress(address)}: ${err}`);
        res.setHeader('Cache-Control', 'no-store, no-cache');
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(503).json(
          buildProblemDetails({
            status: 503,
            message: 'Authentication service temporarily unavailable',
            error: 'Authentication service temporarily unavailable',
          }),
        );
        return;

      }
      this.logger.warn(`Challenge lookup failed for ${this.truncateAddress(address)}: ${err}`);
      this.unauthorized(res, { statusCode: 401, message: 'Authentication service unavailable' });
      return;
    }

    if (!challenge) {
      this.logger.warn(`Header-auth rejected: no challenge found for ${this.truncateAddress(address)}`);
      this.unauthorized(res, {
        statusCode: 401,
        message:    'No auth challenge found. Request a challenge via GET /auth/challenge first.',
      });
      return;
    }

    if (challenge.expiresAt && challenge.expiresAt < new Date()) {
      this.logger.warn(`Header-auth rejected: challenge expired for ${this.truncateAddress(address)}`);
      await this.prisma.authChallenge.delete({ where: { walletAddress: address } }).catch(() => {});
      this.unauthorized(res, { statusCode: 401, message: 'Auth challenge expired. Request a new challenge.' });
      return;
    }

    try {
      const messageBuffer = Buffer.from(message, 'utf8');
      const nonceBuffer = Buffer.from(challenge.nonce, 'utf8');
      // #1005 — require an exact length and content match. The old zero-padded
      // comparison accepted `nonce + NUL bytes` as equal to the nonce.
      if (
        messageBuffer.length !== nonceBuffer.length ||
        !timingSafeEqual(messageBuffer, nonceBuffer)
      ) {
        this.logger.warn(`Header-auth rejected: message does not match nonce for ${this.truncateAddress(address)}`);
        this.unauthorized(res, { statusCode: 401, message: 'Invalid challenge message' });
        return;
      }
    } catch (err) {
      this.logger.warn(`Header-auth rejected: nonce comparison failed for ${this.truncateAddress(address)}`);
      this.unauthorized(res, { statusCode: 401, message: 'Invalid challenge message' });
      return;
    }

    try {
      const keypair      = Keypair.fromPublicKey(address);
      const messageBytes = Buffer.from(message, 'utf8');
      const sigBytes     = Buffer.from(signature, 'base64');
      const isValid      = keypair.verify(messageBytes, sigBytes);

      if (!isValid) {
        this.logger.warn(`Invalid signature from wallet: ${this.truncateAddress(address)}`);
        this.unauthorized(res, { statusCode: 401, message: 'Invalid wallet signature' });
        return;
      }
    } catch (err) {
      this.logger.warn(`Signature verification error for ${this.truncateAddress(address)}: ${err}`);
      this.unauthorized(res, { statusCode: 401, message: 'Signature verification failed' });
      return;
    }

    // #1006 — consume the nonce atomically (GETDEL) so a concurrent replay of
    // the same signed request cannot also pass, independent of the DB delete.
    if (fromRedis) {
      let consumed: string | null = null;
      try {
        consumed = typeof this.redis.getdel === 'function'
          ? await this.redis.getdel(`auth:nonce:${address}`)
          : challenge.nonce;
      } catch (err) {
        this.logger.warn(`Failed to consume redis nonce for ${this.truncateAddress(address)}: ${err}`);
      }
      if (consumed === null) {
        this.logger.warn(`Header-auth rejected: nonce already used for ${this.truncateAddress(address)}`);
        this.unauthorized(res, { statusCode: 401, message: 'Challenge already used. Request a new challenge.' });
        return;
      }
    } else {
      await this.redis.del(`auth:nonce:${address}`).catch((err) => {
        this.logger.warn(`Failed to delete redis nonce for ${this.truncateAddress(address)}: ${err}`);
      });
    }
    await this.prisma.authChallenge.delete({ where: { walletAddress: address } }).catch((err) => {
      this.logger.warn(`Failed to delete challenge for ${this.truncateAddress(address)}: ${err}`);
    });

    req.wallet = address;
    this.logger.log(`Wallet authenticated via header: ${this.truncateAddress(address)}`);
    next();
  }
}
