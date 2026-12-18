import {
  Controller,
  Post,
  Body,
  UnauthorizedException,
  BadRequestException,
  Logger,
  HttpCode,
  HttpStatus,
  Get,
  Query,
  Inject,
  Header,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBody } from '@nestjs/swagger';
import { ApiErrorResponse } from '../common/swagger/api-error-responses';
import { Throttle } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { Keypair } from '@stellar/stellar-sdk';
import { JwtService } from './jwt.service';
import { PrismaService } from '../prisma/prisma.service';
import { WalletLoginDto } from './dto/wallet-login.dto';
import * as crypto from 'crypto';
import { timingSafeEqual } from 'crypto';

// Auth endpoints are brute-force/enumeration targets, so they get a tighter
// limit than the app-wide default (60 req/60s) configured in app.module.ts.
const AUTH_THROTTLE = { default: { limit: 10, ttl: 60000 } };
const DEFAULT_NONCE_TTL_SECONDS = 300; // 5 minutes

// #814 — progressive lockout. Each lockout a wallet triggers doubles the next
// one (base * 2^(level - 1)), capped at a day, so waiting out the lockout
// window no longer gives an attacker a fresh batch of attempts at the same
// rate. The level decays after a week without a new lockout, and resets on a
// successful login.
export const MAX_LOCKOUT_DURATION_SECONDS = 24 * 60 * 60;
export const LOCKOUT_LEVEL_DECAY_SECONDS = 7 * 24 * 60 * 60;

export function computeLockoutDurationSeconds(
  baseSeconds: number,
  level: number,
  capSeconds = MAX_LOCKOUT_DURATION_SECONDS,
): number {
  const safeBase = Number.isFinite(baseSeconds) && baseSeconds > 0 ? baseSeconds : 900;
  const exponent = Math.min(Math.max(0, Math.floor(level) - 1), 30);
  return Math.min(safeBase * 2 ** exponent, capSeconds);
}

/**
 * AuthController — wallet-based authentication endpoint.
 *
 * The client requests a challenge nonce (stored in Redis with TTL), signs it
 * with their Stellar keypair (Ed25519), and submits it to /login.
 * Nonces are single-use and consumed atomically to prevent replay attacks.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Record a failed login (#723) and, when it reaches the threshold, start a
   * progressively longer lockout (#814). Redis errors are logged rather than
   * thrown so a store hiccup can't turn a failed login into a 500.
   */
  private async recordFailedLogin(
    walletAddress: string,
    maxFailedAttempts: number,
    baseLockoutSeconds: number,
  ): Promise<void> {
    const lockoutKey = `auth:lockout:${walletAddress}`;
    const levelKey = `auth:lockout-level:${walletAddress}`;
    try {
      const failures = await this.redis.incr(lockoutKey);
      // #1004 — always (re)arm the TTL after INCR so a crash between the two
      // calls on the first failure cannot leave a counter that never expires.
      await this.redis.expire(lockoutKey, baseLockoutSeconds);
      // #968 — fire on >= so a skipped exact value still arms the lockout.
      // Level bumps only when the threshold is first reached so later
      // failures in the same window cannot stack progressive backoff.
      if (failures >= maxFailedAttempts) {
        let level = 1;
        if (failures === maxFailedAttempts) {
          level = await this.redis.incr(levelKey);
          await this.redis.expire(levelKey, LOCKOUT_LEVEL_DECAY_SECONDS);
        }
        const duration = computeLockoutDurationSeconds(baseLockoutSeconds, level);
        await this.redis.expire(lockoutKey, duration);
        this.logger.warn(
          `Account locked after ${failures} failed attempts: ${walletAddress} (level ${level}, ${duration}s)`,
        );
      }
    } catch (err) {
      this.logger.warn(`Failed to record login failure for ${walletAddress}: ${err}`);
    }
  }

  /**
   * Helper to atomically consume the nonce from Redis for a wallet address.
   * Uses Redis GETDEL (Redis >= 6.2) or an atomic Lua script fallback.
   * Consuming the nonce atomically guarantees that concurrent login requests
   * cannot both succeed using the same nonce.
   */
  private async consumeNonce(wallet: string): Promise<string | null> {
    const key = `auth:nonce:${wallet}`;
    try {
      if (typeof this.redis.getdel === 'function') {
        const val = await this.redis.getdel(key);
        // #1002 — only a non-empty string counts as a consumed nonce.
        if (typeof val === 'string' && val.length > 0) return val;
      }
    } catch {
      // Fallback to Lua script if GETDEL is not supported on older Redis versions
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
      return typeof res === 'string' && res.length > 0 ? res : null;
    } catch {
      return null;
    }
  }

  /**
   * GET /api/v1/auth/challenge
   * Issue a server-generated nonce for a given wallet address.
   */
  @Get('challenge')
  @Throttle(AUTH_THROTTLE)
  // #819 — the nonce is in the body, so the 200 must not be cached or stored
  // by proxies/CDNs any more than the 401s are.
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Obtain a server-issued nonce before login',
    description:
      'Step 1 of 2 in the wallet-based auth flow. Returns a cryptographically random ' +
      'nonce tied to the given wallet address. The nonce expires in 5 minutes and must ' +
      'be signed by the wallet private key, then submitted to POST /auth/login.',
  })
  @ApiResponse({ status: 200, description: 'Returns the challenge nonce' })
  @ApiErrorResponse(400, 'Invalid or missing Stellar wallet address (must match /^G[A-Z2-7]{55}$/).', undefined, 'Invalid or missing Stellar wallet address')
  @ApiErrorResponse(429, 'Rate limit exceeded — auth endpoints allow 10 req / 60 s.', undefined, 'Too many requests. Please try again later.')
  async getChallenge(@Query('wallet') wallet: string) {
    if (!wallet || !/^G[A-Z2-7]{55}$/.test(wallet)) {
      throw new BadRequestException('Invalid or missing Stellar wallet address');
    }

    // #967 — return an existing unexpired nonce instead of overwriting it, so
    // a client that already signed the first challenge is not invalidated.
    const key = `auth:nonce:${wallet}`;
    const existing = await this.redis.get(key);
    if (existing) {
      return {
        success: true,
        data: existing,
      };
    }

    // Generate a secure, cryptographically random nonce (32 bytes = 64 hex characters)
    const nonce = crypto.randomBytes(32).toString('hex');
    const parsedTtl = parseInt(
      this.configService?.get<string>('AUTH_NONCE_TTL_SECONDS') ?? `${DEFAULT_NONCE_TTL_SECONDS}`,
      10,
    );
    // #1003 — a non-numeric or non-positive value must not reach Redis EX.
    const ttlSeconds =
      Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : DEFAULT_NONCE_TTL_SECONDS;

    // SET NX so a concurrent challenge request cannot clobber a live nonce
    const result = await this.redis.set(key, nonce, 'EX', ttlSeconds, 'NX');
    if (result !== 'OK') {
      const winner = await this.redis.get(key);
      if (winner) {
        return {
          success: true,
          data: winner,
        };
      }
      throw new BadRequestException('Failed to issue challenge');
    }

    // Also mirror to DB for backward compatibility if prisma is configured
    if (this.prisma?.authChallenge) {
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
      await this.prisma.authChallenge.upsert({
        where: { walletAddress: wallet },
        update: { nonce, expiresAt, createdAt: new Date() },
        create: { walletAddress: wallet, nonce, expiresAt },
      }).catch((err) => {
        this.logger.warn(`Failed to mirror challenge to DB: ${err.message}`);
      });
    }

    return {
      success: true,
      data: nonce,
    };
  }

  /**
   * POST /api/v1/auth/login
   * Verify a Stellar wallet signature and return a JWT.
   */
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle(AUTH_THROTTLE)
  @ApiOperation({
    summary: 'Authenticate with a Stellar wallet signature and receive a JWT',
    description:
      'Step 2 of 2 in the wallet-based auth flow. Sign the nonce obtained from ' +
      'GET /auth/challenge with your Stellar private key (Ed25519), base64-encode the ' +
      'signature, and submit it here. On success, returns a signed JWT to use as ' +
      'Bearer token in subsequent authenticated requests.',
  })
  @ApiBody({ type: WalletLoginDto })
  @ApiResponse({ status: 200, description: 'Returns a JWT token for the authenticated wallet' })
  @ApiErrorResponse(401, 'Invalid, expired, or missing wallet signature / challenge.', undefined, 'Invalid or expired authentication challenge')
  @ApiErrorResponse(429, 'Rate limit exceeded — auth endpoints allow 10 req / 60 s.', undefined, 'Too many requests. Please try again later.')
  async login(@Body() dto: WalletLoginDto) {
    const { walletAddress, signature, message } = dto;

    if (!walletAddress || !/^G[A-Z2-7]{55}$/.test(walletAddress)) {
      this.logger.warn(`Login rejected: invalid wallet address format for ${walletAddress}`);
      throw new UnauthorizedException('Invalid or expired authentication challenge');
    }

    // #723 — Check account lockout before processing login.
    const lockoutKey = `auth:lockout:${walletAddress}`;
    const lockoutCount = await this.redis.get(lockoutKey);
    const maxFailedAttempts = parseInt(
      this.configService?.get<string>('AUTH_MAX_FAILED_ATTEMPTS') ?? '5',
      10,
    );
    const lockoutDurationSec = parseInt(
      this.configService?.get<string>('AUTH_LOCKOUT_DURATION_SECONDS') ?? '900',
      10,
    );

    if (lockoutCount && parseInt(lockoutCount, 10) >= maxFailedAttempts) {
      this.logger.warn(`Login rejected: account locked for ${walletAddress} (${lockoutCount} failed attempts)`);
      throw new UnauthorizedException('Account temporarily locked due to repeated failed login attempts');
    }

    // Atomically consume the nonce from Redis keyed by wallet address.
    // Decision: We deliberately consume the nonce BEFORE signature verification.
    // This is safer because consuming the nonce on any verification attempt
    // (success or failure) prevents replay attacks, prevents brute-forcing
    // signatures against a valid nonce, and eliminates race conditions.
    let storedNonce = await this.consumeNonce(walletAddress);

    // Fallback to database challenge if Redis did not have the key (e.g. during migration)
    if (!storedNonce && this.prisma?.authChallenge) {
      try {
        const challenge = await this.prisma.authChallenge.findUnique({
          where: { walletAddress },
        });
        if (challenge) {
          await this.prisma.authChallenge.delete({ where: { walletAddress } }).catch(() => {});
          if (challenge.expiresAt >= new Date()) {
            storedNonce = challenge.nonce;
          }
        }
      } catch {
        // Ignore DB fallback lookup error
      }
    }

    // Reject unknown, expired, reused, and wrong-address nonces with the same generic 401
    if (!storedNonce) {
      this.logger.warn(`Login rejected: no active challenge found (or expired/reused) for ${walletAddress}`);
      throw new UnauthorizedException('Invalid or expired authentication challenge');
    }

    // Ensure the signed message actually matches the stored nonce.
    // Constant-time comparison prevents timing side-channel leaks.
    const msgBuf = Buffer.from(message, 'utf8');
    const nonceBuf = Buffer.from(storedNonce, 'utf8');
    const nonceMatches =
      msgBuf.length === nonceBuf.length && timingSafeEqual(msgBuf, nonceBuf);
    if (!nonceMatches) {
      this.logger.warn(`Login rejected: message does not match stored nonce for ${walletAddress}`);
      throw new UnauthorizedException('Invalid or expired authentication challenge');
    }

    try {
      const keypair = Keypair.fromPublicKey(walletAddress);
      const messageBytes = Buffer.from(message, 'utf8');
      const sigBytes = Buffer.from(signature, 'base64');
      const isValid = keypair.verify(messageBytes, sigBytes);

      if (!isValid) {
        this.logger.warn(`Login rejected: invalid signature from ${walletAddress}`);
        // #723 / #814 — Record failed attempt and check for lockout.
        await this.recordFailedLogin(walletAddress, maxFailedAttempts, lockoutDurationSec);
        throw new UnauthorizedException('Invalid or expired authentication challenge');
      }
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      this.logger.warn(`Signature verification error: ${err}`);
      // #723 / #814 — Record failed attempt on verification error.
      await this.recordFailedLogin(walletAddress, maxFailedAttempts, lockoutDurationSec);
      throw new UnauthorizedException('Invalid or expired authentication challenge');
    }

    // #723 / #814 — Reset the failure counter and lockout level on success.
    await this.redis.del(lockoutKey);
    await this.redis.del(`auth:lockout-level:${walletAddress}`);

    const token = this.jwtService.sign(walletAddress);
    this.logger.log(`Login successful: wallet=${walletAddress.slice(0, 8)}...${walletAddress.slice(-4)}`);

    return {
      success: true,
      data: {
        token,
        walletAddress,
        expiresIn: this.jwtService.expiresIn,
      },
    };
  }
}


