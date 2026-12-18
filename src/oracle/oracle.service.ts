import {
  Injectable,
  Inject,
  Logger,
  BadRequestException,
  ServiceUnavailableException,
  OnApplicationShutdown,
  OnModuleDestroy,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import axios from "axios";
import { PrismaService } from "../prisma/prisma.service";

/** Circuit breaker states. */
enum CircuitState {
  CLOSED = "CLOSED",
  OPEN = "OPEN",
  HALF_OPEN = "HALF_OPEN",
}

/**
 * Lightweight circuit breaker for external API calls.
 *
 * After `failureThreshold` consecutive failures the circuit opens and
 * subsequent calls fail fast without hitting the network.  After
 * `resetTimeoutMs` the circuit moves to HALF_OPEN, allowing one probe
 * request through.  A success closes the circuit; a failure reopens it.
 *
 * Exported so oracle.module.ts can create shared singleton instances via
 * NestJS providers (#563), preserving state across OracleService re-instantiations.
 */
export class CircuitBreaker {
  private state: CircuitState = CircuitState.CLOSED;
  private failureCount = 0;
  private lastFailureTime = 0;
  private probeInFlight = false;
  private readonly logger: Logger;

  constructor(
    private readonly name: string,
    private readonly failureThreshold: number = 5,
    private readonly resetTimeoutMs: number = 30_000,
    private readonly probeTimeoutMs: number = 15_000,
  ) {
    this.logger = new Logger(`CircuitBreaker:${name}`);
  }

  /**
   * Returns the current state, transitioning OPEN -> HALF_OPEN once
   * `resetTimeoutMs` has elapsed.
   *
   * #994 — this mutation and the `probeInFlight` claim that follows in
   * `execute()` cannot race across concurrent callers: Node.js runs
   * synchronous code to completion before yielding to another call, and
   * there is no `await` between this check and the claim, so no other
   * call can observe a half-transitioned state in between.
   */
  getState(): CircuitState {
    if (
      this.state === CircuitState.OPEN &&
      Date.now() - this.lastFailureTime >= this.resetTimeoutMs
    ) {
      this.state = CircuitState.HALF_OPEN;
      this.probeInFlight = false;
      this.logger.warn(`Circuit half-open — allowing probe request (previously failed ${this.failureCount} times)`);
    }
    return this.state;
  }

  /**
   * #993 — races fn() against probeTimeoutMs so a probe that never settles
   * can't leave `probeInFlight` stuck forever. The timeout rejection flows
   * through the normal catch -> onFailure() path, which always clears
   * `probeInFlight`.
   */
  private withProbeTimeout<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Circuit breaker probe for "${this.name}" timed out after ${this.probeTimeoutMs}ms`,
          ),
        );
      }, this.probeTimeoutMs);
      timer.unref?.();
      fn().then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const currentState = this.getState();

    if (currentState === CircuitState.OPEN) {
      this.logger.warn(
        `Circuit open — failing fast (${this.failureCount} consecutive failures)`,
      );
      throw new ServiceUnavailableException(
        `External service "${this.name}" is temporarily unavailable (circuit open)`,
      );
    }

    if (currentState === CircuitState.HALF_OPEN) {
      if (this.probeInFlight) {
        this.logger.warn(
          `Circuit half-open — probe already in flight, rejecting concurrent request`,
        );
        throw new ServiceUnavailableException(
          `External service "${this.name}" is temporarily unavailable (circuit half-open, probe in flight)`,
        );
      }
      this.probeInFlight = true;
    }

    try {
      const result =
        currentState === CircuitState.HALF_OPEN
          ? await this.withProbeTimeout(fn)
          : await fn();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure(error);
      throw error;
    }
  }

  private onSuccess(): void {
    if (this.state === CircuitState.HALF_OPEN) {
      this.logger.log("Probe succeeded — circuit closed");
    }
    this.probeInFlight = false;
    this.failureCount = 0;
    this.state = CircuitState.CLOSED;
  }

  private onFailure(error: unknown): void {
    // Release the half-open probe slot on every failure, including the client
    // errors below that do not count toward the threshold. Otherwise a failed
    // probe that stays under the threshold leaves probeInFlight set and blocks
    // every later request (#825).
    this.probeInFlight = false;
    // Only count 5xx and network errors as circuit-breaking failures.
    // 4xx client errors (bad request, invalid key, etc.) indicate a caller
    // misconfiguration, not an upstream outage — opening the circuit on
    // #548 them would block all subsequent valid requests too.
    const status = (error as any)?.response?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      this.logger.warn(
        `Circuit breaker: ignoring client error ${status} on "${this.name}" (not counting toward threshold)`,
      );
      return;
    }

    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.failureThreshold) {
      this.state = CircuitState.OPEN;
      this.logger.error(
        `Circuit opened after ${this.failureCount} consecutive failures — will retry in ${this.resetTimeoutMs}ms`,
      );
    }
  }
}

export interface OracleReading {
  dataType: string;
  key: string;
  value: string; // 7-decimal fixed point, serialized as string to survive JSON.stringify
  confidence: number;
  timestamp: number;
  source: string;
  /** OK when the upstream returned real data, NO_DATA when the value is unknown (#171). */
  status?: "OK" | "NO_DATA";
  /**
   * #712 — Start of the idempotency bucket this reading was stored under. Set
   * when a reading is loaded from the database; optional because upstream
   * fetches build readings before they are persisted.
   */
  bucketStart?: Date;
}

/** Length of an oracle idempotency bucket in ms — matches the hourly cron cadence (#172). */
export const ORACLE_BUCKET_MS = 3_600_000;

/**
 * Plausibility bounds applied to upstream values before they can reach the
 * chain (#173). Anything outside these ranges is treated as a fetch failure.
 */
export const SANITY_BOUNDS = {
  /** Monthly rainfall in mm — negative is impossible, 20m/month is far beyond any record. */
  rainfall: { min: 0, max: 20_000 },
  /** Daily max temperature in °C. */
  temperature: { min: -100, max: 100 },
  /** Flight departure delay in minutes — capped at 14 days. */
  delay: { min: 0, max: 20_160 },
} as const;

/**
 * OracleService — fetches real-world data and formats it for on-chain submission.
 *
 * Data sources:
 *  - Weather (rainfall, temperature, wind): Open-Meteo API (free, no key)
 *  - Flight status: AviationStack API (key required)
 *  - DeFi events: On-chain monitoring via Stellar RPC
 *
 * All values are expressed in 7-decimal fixed point to match Stellar asset precision.
 * Example: 32.4mm rainfall → 324_000_000 (multiply by 10^7)
 */
interface BufferedReading {
  reading: OracleReading;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * #820 — Delay before retrying a 429. `Retry-After` may be missing,
 * non-numeric or an HTTP date; `parseInt` then yields NaN and
 * `setTimeout(fn, NaN)` fires immediately, hammering the rate-limited
 * endpoint. Use the header's seconds when it is a finite non-negative
 * number, otherwise fall back to exponential backoff (2^attempt seconds).
 */
export function rateLimitRetryDelayMs(retryAfter: unknown, attempt: number): number {
  const seconds =
    typeof retryAfter === 'string' || typeof retryAfter === 'number'
      ? parseInt(String(retryAfter), 10)
      : NaN;
  return Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : Math.pow(2, attempt) * 1000;
}

/** Clock skew tolerated for reading timestamps before a reading counts as future-dated (#703). */
const FUTURE_SKEW_TOLERANCE_SECONDS = 60;

@Injectable()
export class OracleService implements OnApplicationShutdown, OnModuleDestroy {
  private readonly logger = new Logger(OracleService.name);
  private readonly openMeteoBreaker: CircuitBreaker;
  private readonly aviationStackBreaker: CircuitBreaker;

  // #686 — Batching configuration and in-memory buffer
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxBufferSize: number;
  private readonly buffer: BufferedReading[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private isFlushing = false;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    @Inject('CIRCUIT_BREAKER_OPEN_METEO') openMeteoBreaker: CircuitBreaker,
    @Inject('CIRCUIT_BREAKER_AVIATIONSTACK') aviationStackBreaker: CircuitBreaker,
  ) {
    this.openMeteoBreaker = openMeteoBreaker;
    this.aviationStackBreaker = aviationStackBreaker;

    // #686 — Read and validate batching configuration with documented defaults
    const envBatchSize = config.get<string>('ORACLE_BATCH_SIZE');
    if (envBatchSize !== undefined && envBatchSize !== '') {
      const parsed = Number(envBatchSize);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
        throw new Error('ORACLE_BATCH_SIZE must be a positive integer between 1 and 1000');
      }
      this.batchSize = parsed;
    } else {
      this.batchSize = 50;
    }

    const envFlushInterval = config.get<string>('ORACLE_FLUSH_INTERVAL_MS');
    if (envFlushInterval !== undefined && envFlushInterval !== '') {
      const parsed = Number(envFlushInterval);
      if (!Number.isInteger(parsed) || parsed < 10 || parsed > 60000) {
        throw new Error('ORACLE_FLUSH_INTERVAL_MS must be an integer between 10 and 60000');
      }
      this.flushIntervalMs = parsed;
    } else {
      this.flushIntervalMs = 1000;
    }

    const envMaxBuffer = config.get<string>('ORACLE_BUFFER_MAX_SIZE');
    if (envMaxBuffer !== undefined && envMaxBuffer !== '') {
      const parsed = Number(envMaxBuffer);
      if (!Number.isInteger(parsed) || parsed < 10 || parsed > 10000) {
        throw new Error('ORACLE_BUFFER_MAX_SIZE must be an integer between 10 and 10000');
      }
      this.maxBufferSize = parsed;
    } else {
      this.maxBufferSize = 1000;
    }
  }

  getBatchSize(): number {
    return this.batchSize;
  }

  getFlushIntervalMs(): number {
    return this.flushIntervalMs;
  }

  getMaxBufferSize(): number {
    return this.maxBufferSize;
  }

  getBufferSize(): number {
    return this.buffer.length;
  }

  /**
   * Truncate a Unix-second timestamp to the start of its idempotency bucket (#172).
   * All replicas processing the same cron cycle derive the same bucket, so their
   * upserts collapse onto a single row.
   */
  bucketStartFor(
    timestampSeconds: number,
    bucketMs: number = ORACLE_BUCKET_MS,
  ): Date {
    // Truncate to whole seconds before converting to ms so that a float input
    // very close to a bucket boundary (e.g. 1719576599.9999) maps to the same
    // bucket as its integer counterpart rather than slipping into the next one.
    const ms = Math.trunc(timestampSeconds) * 1000;
    return new Date(Math.floor(ms / bucketMs) * bucketMs);
  }

  /**
   * Reject implausible upstream values before they can be submitted on-chain (#173).
   * Out-of-range data is treated as a fetch failure so the worker's retry/skip
   * path handles it instead of the contract.
   */
  private assertWithinBounds(
    label: keyof typeof SANITY_BOUNDS,
    value: number,
    key: string,
  ): void {
    const bounds = SANITY_BOUNDS[label];
    if (!Number.isFinite(value) || value < bounds.min || value > bounds.max) {
      this.logger.error(
        `Rejecting out-of-range ${label} value for key=${key}: ${value} (allowed ${bounds.min}..${bounds.max})`,
      );
      throw new ServiceUnavailableException(
        `Upstream ${label} value ${value} is outside the plausible range ${bounds.min}..${bounds.max}`,
      );
    }
  }

  /**
   * Shared validation for persistReading and persistReadings (#821).
   * Returns the first rule the reading breaks, with the log line to emit.
   */
  private validateReading(
    reading: OracleReading,
    nowSeconds: number,
  ): { ok: true } | { ok: false; reason: "mock" | "invalid_confidence" | "future"; log: string } {
    if (reading.confidence === 0 || reading.status === "NO_DATA" || reading.source === "mock") {
      return { ok: false, reason: "mock", log: `Skipping persistence of mock/confidence-0 reading for key: ${reading.key}` };
    }
    if (!Number.isFinite(reading.confidence) || reading.confidence < 0 || reading.confidence > 100) {
      return {
        ok: false,
        reason: "invalid_confidence",
        log: `Rejecting reading with invalid confidence ${reading.confidence} for key: ${reading.key}`,
      };
    }
    if (reading.timestamp > nowSeconds + FUTURE_SKEW_TOLERANCE_SECONDS) {
      return {
        ok: false,
        reason: "future",
        log: `Rejecting future-dated reading for key=${reading.key}: timestamp=${reading.timestamp} now=${nowSeconds}`,
      };
    }
    return { ok: true };
  }

  /**
   * Persist multiple OracleReadings in batches (#686).
   * Groups rows into chunks of batchSize and persists them in multi-query transactions.
   */
  async persistReadings(readings: OracleReading[]): Promise<void> {
    if (!readings || readings.length === 0) return;

    const validReadings: OracleReading[] = [];
    const nowSeconds = Math.floor(Date.now() / 1000);

    for (const reading of readings) {
      const check = this.validateReading(reading, nowSeconds);
      if (!check.ok) {
        // Batches skip rejected readings rather than failing the whole batch (#804).
        if ("reason" in check && check.reason === "mock") {
          this.logger.warn(check.log);
        } else if ("reason" in check) {
          this.logger.error(check.log);
        }
        continue;
      }
      validReadings.push(reading);
    }

    if (validReadings.length === 0) return;

    if (this.batchSize <= 1) {
      for (const reading of validReadings) {
        await this.executeSingleUpsert(reading);
      }
      return;
    }

    // Process in chunks of batchSize
    for (let i = 0; i < validReadings.length; i += this.batchSize) {
      const chunk = validReadings.slice(i, i + this.batchSize);
      try {
        await this.executeUpsertBatch(chunk);
        for (const r of chunk) {
          this.readingCache.delete(r.key);
          this.logger.log(`OracleReading persisted: key=${r.key} value=${r.value}`);
        }
      } catch (batchErr) {
        this.logger.error(
          `Batch upsert failed for chunk of ${chunk.length} readings; falling back to individual inserts: ${(batchErr as Error).message}`,
        );
        // Fall back to individual inserts to isolate any single bad row
        for (const r of chunk) {
          try {
            await this.executeSingleUpsert(r);
          } catch (singleErr) {
            this.logger.error(
              `Individual upsert failed for key=${r.key}: ${(singleErr as Error).message}`,
            );
          }
        }
      }
    }
  }

  /**
   * Persist an OracleReading to the database (buffered when batchSize > 1) (#686).
   */
  async persistReading(reading: OracleReading): Promise<void> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const check = this.validateReading(reading, nowSeconds);
    if (!check.ok) {
      if ("reason" in check && check.reason === "mock") {
        this.logger.warn(check.log);
      } else if ("reason" in check) {
        this.logger.error(check.log);
      }
      if ("reason" in check && check.reason === "future") {
        // #703 — a future-dated reading would corrupt claim triggers, so the caller hears about it.
        throw new BadRequestException(
          `Reading timestamp ${reading.timestamp} is in the future (max ${FUTURE_SKEW_TOLERANCE_SECONDS}s clock skew allowed)`,
        );
      }
      return;
    }

    // Direct insert when batchSize is 1 (matches legacy 1:1 behavior)
    if (this.batchSize <= 1) {
      await this.executeSingleUpsert(reading);
      return;
    }

    // Backpressure / bounded capacity check
    if (this.buffer.length >= this.maxBufferSize) {
      this.logger.error(`Oracle buffer full (${this.buffer.length}/${this.maxBufferSize}); rejecting reading`);
      throw new ServiceUnavailableException('Oracle reading buffer full; backpressure applied');
    }

    return new Promise<void>((resolve, reject) => {
      this.buffer.push({ reading, resolve, reject });
      if (this.buffer.length >= this.batchSize) {
        this.flushBuffer();
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => this.flushBuffer(), this.flushIntervalMs);
        if (typeof (this.flushTimer as any).unref === 'function') {
          (this.flushTimer as any).unref();
        }
      }
    });
  }

  /**
   * Flush pending buffered readings to the database in chunks of batchSize (#686).
   */
  async flushBuffer(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.buffer.length === 0 || this.isFlushing) {
      return;
    }

    this.isFlushing = true;
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.splice(0, this.batchSize);
        if (batch.length === 0) break;

        const readings = batch.map((item) => item.reading);
        try {
          await this.executeUpsertBatch(readings);
          for (const item of batch) {
            this.readingCache.delete(item.reading.key);
            this.logger.log(`OracleReading persisted: key=${item.reading.key} value=${item.reading.value}`);
            item.resolve();
          }
        } catch (batchErr) {
          this.logger.error(
            `Batch upsert failed for ${readings.length} readings; falling back to individual inserts: ${(batchErr as Error).message}`,
          );
          // Fall back to individual inserts to isolate any single bad row
          for (const item of batch) {
            try {
              await this.executeSingleUpsert(item.reading);
              item.resolve();
            } catch (singleErr) {
              this.logger.error(
                `Individual upsert failed for key=${item.reading.key}: ${(singleErr as Error).message}`,
              );
              item.reject(singleErr);
            }
          }
        }
      }
    } finally {
      this.isFlushing = false;
      if (this.buffer.length > 0 && !this.flushTimer) {
        this.flushTimer = setTimeout(() => this.flushBuffer(), this.flushIntervalMs);
        if (typeof (this.flushTimer as any).unref === 'function') {
          (this.flushTimer as any).unref();
        }
      }
    }
  }

  private async executeUpsertBatch(readings: OracleReading[]): Promise<void> {
    if (readings.length === 0) return;
    const ops = readings.map((reading) =>
      this.prisma.oracleReading.upsert({
        where: {
          key_source_bucket: {
            key: reading.key,
            source: reading.source,
            bucketStart: this.bucketStartFor(reading.timestamp),
          },
        },
        update: {
          dataType: reading.dataType,
          value: BigInt(reading.value),
          confidence: reading.confidence,
          submittedAt: new Date(),
        },
        create: {
          dataType: reading.dataType,
          key: reading.key,
          value: BigInt(reading.value),
          confidence: reading.confidence,
          source: reading.source,
          bucketStart: this.bucketStartFor(reading.timestamp),
        },
      }),
    );
    await this.prisma.$transaction(ops);
  }

  private async executeSingleUpsert(reading: OracleReading): Promise<void> {
    await this.prisma.oracleReading.upsert({
      where: {
        key_source_bucket: {
          key: reading.key,
          source: reading.source,
          bucketStart: this.bucketStartFor(reading.timestamp),
        },
      },
      update: {
        dataType: reading.dataType,
        value: BigInt(reading.value),
        confidence: reading.confidence,
        submittedAt: new Date(),
      },
      create: {
        dataType: reading.dataType,
        key: reading.key,
        value: BigInt(reading.value),
        confidence: reading.confidence,
        source: reading.source,
        bucketStart: this.bucketStartFor(reading.timestamp),
      },
    });
    this.readingCache.delete(reading.key);
    this.logger.log(
      `OracleReading persisted: key=${reading.key} value=${reading.value}`,
    );
  }

  /**
   * Flush on application shutdown through existing shutdown hooks (#686).
   */
  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(`OracleService shutting down (signal: ${signal || 'none'}) - flushing buffer`);
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flushBuffer();
  }

  async onModuleDestroy(): Promise<void> {
    await this.onApplicationShutdown('module-destroy');
  }

  /**
   * Atomically claim the right to submit a reading on-chain for its bucket (#172).
   *
   * The conditional update is the distributed lock: only the replica whose
   * UPDATE matches the still-unsubmitted row gets a count of 1, every other
   * replica gets 0 and skips the contract call.
   */
  async claimForOnChainSubmission(reading: OracleReading): Promise<boolean> {
    const { count } = await this.prisma.oracleReading.updateMany({
      where: {
        key: reading.key,
        source: reading.source,
        bucketStart: this.bucketStartFor(reading.timestamp),
        onChainSubmitted: false,
      },
      data: { onChainSubmitted: true },
    });

    if (count === 0) {
      this.logger.warn(
        `Duplicate oracle submission suppressed for key=${reading.key} bucket=${this.bucketStartFor(reading.timestamp).toISOString()}`,
      );
      return false;
    }
    return true;
  }

  /** Record the transaction hash of a successful on-chain submission (#172). */
  async recordOnChainSubmission(
    reading: OracleReading,
    txHash: string,
  ): Promise<void> {
    await this.prisma.oracleReading.updateMany({
      where: {
        key: reading.key,
        source: reading.source,
        bucketStart: this.bucketStartFor(reading.timestamp),
      },
      data: { onChainTxHash: txHash },
    });
  }

  /**
   * Release a claim whose on-chain submission failed so the next cron cycle can
   * retry the same bucket (#172).
   */
  async releaseOnChainClaim(reading: OracleReading): Promise<void> {
    await this.prisma.oracleReading.updateMany({
      where: {
        key: reading.key,
        source: reading.source,
        bucketStart: this.bucketStartFor(reading.timestamp),
        onChainTxHash: null,
      },
      data: { onChainSubmitted: false },
    });
  }

  /** Get a page of stored oracle readings ordered by submittedAt desc. */
  async getAllReadings(limit = 100, page = 1): Promise<OracleReading[]> {
    const records = await this.prisma.oracleReading.findMany({
      orderBy: { submittedAt: "desc" },
      skip: (page - 1) * limit,
      take: Math.min(limit, 500),
    });

    return records.map((record) => ({
      dataType: record.dataType,
      key: record.key,
      value: record.value.toString(),
      confidence: record.confidence,
      timestamp: Math.floor(record.submittedAt.getTime() / 1000),
      source: record.source,
      // #712 — expose the bucket start so callers can report it as the reading time.
      bucketStart: record.bucketStart,
    }));
  }

  /** Get the latest reading for a given oracle key from the database. */
  // #727 — cache recent reads to avoid repeated identical queries.
  private readonly readingCache = new Map<string, { value: OracleReading | null; expiresAt: number }>();
  private static readonly READING_CACHE_TTL_MS = 30_000;

  async getLatestReading(key: string): Promise<OracleReading | null> {
    // Check cache first (#727)
    const cached = this.readingCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    // #265 — submittedAt alone has no guaranteed tiebreak on ties (plausible
    // under bulk/backfill writes or fast successive submissions), and this
    // result directly drives claim payout decisions. id is a stable secondary
    // sort key.
    const record = await this.prisma.oracleReading.findFirst({
      where: { key },
      orderBy: [{ submittedAt: "desc" }, { id: "desc" }],
    });

    const result = record
      ? {
          dataType: record.dataType,
          key: record.key,
          value: record.value.toString(),
          confidence: record.confidence,
          timestamp: Math.floor(record.submittedAt.getTime() / 1000),
          source: record.source,
          // #712 — expose the bucket start so callers can report it as the reading time.
          bucketStart: record.bucketStart,
        }
      : null;

    // Cache the result (#727)
    this.readingCache.set(key, {
      value: result,
      expiresAt: Date.now() + OracleService.READING_CACHE_TTL_MS,
    });

    return result;
  }

  private async executeWithRateLimitBackoff<T>(
    fn: () => Promise<T>,
    maxRetries: number = 3,
    initialDelayMs: number = 1000,
  ): Promise<T> {
    let lastError: any;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error: any) {
        lastError = error;
        const status = error.response?.status;
        if (status === 429) {
          const delayMs = rateLimitRetryDelayMs(error.response?.headers?.['retry-after'], attempt);
          this.logger.warn(
            `Rate limited (429). Attempt ${attempt + 1}/${maxRetries}. Retrying in ${delayMs}ms`,
          );
          if (attempt < maxRetries - 1) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
          }
        } else {
          throw error;
        }
      }
    }
    throw lastError;
  }

  /** Fetch rainfall in mm for a lat/lng coordinate without persisting it. */
  async fetchRainfallReading(
    lat: number,
    lng: number,
    year: number,
    month: number,
  ): Promise<OracleReading> {
    const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
    const endDate = new Date(Date.UTC(year, month, 0));
    const endStr = `${year}-${String(month).padStart(2, "0")}-${endDate.getUTCDate()}`;
    const key = `rainfall:${lat},${lng}:${year}-${String(month).padStart(2, "0")}`;

    // Determine if the requested month is in the past relative to today.
    const today = new Date();
    const isPastMonth =
      year < today.getUTCFullYear() ||
      (year === today.getUTCFullYear() && month < today.getUTCMonth() + 1);

    // Choose appropriate Open-Meteo endpoint.
    // - For past months, use /archive (historical observed data only)
    // - For current/future months, use /forecast (may include forecasted data)
    const url = isPastMonth
      ? `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lng}&daily=precipitation_sum&start_date=${startDate}&end_date=${endStr}&timezone=UTC`
      : `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&daily=precipitation_sum&start_date=${startDate}&end_date=${endStr}&timezone=UTC`;

    const res = await this.openMeteoBreaker.execute(() =>
      this.executeWithRateLimitBackoff(() =>
        axios.get<{
          daily: { precipitation_sum: (number | null)[]; time: string[] };
        }>(url, { timeout: 10_000 }),
      ),
    );

    // Validate upstream response structure (#560).
    if (
      !res.data?.daily ||
      !Array.isArray(res.data.daily.precipitation_sum) ||
      !Array.isArray(res.data.daily.time)
    ) {
      this.logger.error(
        `Open-Meteo returned unexpected response structure for rainfall key=${key}`,
      );
      throw new ServiceUnavailableException(
        "Upstream rainfall data has unexpected structure",
      );
    }

    // Filter to only observed days (date <= today) and exclude null values.
    // For past months from /archive endpoint, all data is observed.
    // For current/forecast months from /forecast endpoint, exclude future forecasts.
    const todayStr = today.toISOString().split("T")[0]; // YYYY-MM-DD format
    const precipitation = res.data.daily.precipitation_sum;
    const times = res.data.daily.time;

    const observedReadings = precipitation.reduce(
      (arr: number[], value, idx) => {
        // Skip null or undefined values (missing data)
        if (value === null || value === undefined) return arr;

        // Check if this day is observed (on or before today)
        const date = times?.[idx];
        if (date && date > todayStr) {
          // Skip future forecasted days
          return arr;
        }

        // Include observed/historical day
        arr.push(value);
        return arr;
      },
      [],
    );

    // Sum only observed rainfall
    const totalMm = observedReadings.reduce((a, b) => a + b, 0);

    // Calculate confidence based on observed days coverage within the month.
    // For past months (all observed), this reflects data completeness.
    // For current month, this reflects how many observed days we have.
    const daysInMonth = endDate.getUTCDate();
    const observedCount = observedReadings.length;
    const coverage = observedCount / daysInMonth;
    // Capped at 95, not 100: the top 5 points are reserved so that a complete
    // month is never reported as fully certain, and the flight-delay reading
    // uses the same ceiling (#826).
    const confidence = Math.round(coverage * 95);

    for (const daily of observedReadings) {
      this.assertWithinBounds("rainfall", daily, key);
    }
    this.assertWithinBounds("rainfall", totalMm, key);

    const oracleReading: OracleReading = {
      dataType: "weather",
      key,
      value: BigInt(Math.round(totalMm * 1e7)).toString(),
      confidence,
      timestamp: Math.floor(Date.now() / 1000),
      source: "open-meteo",
    };

    return oracleReading;
  }

  /** Fetch rainfall in mm for a lat/lng coordinate. Returns 7-decimal fixed point. */
  async fetchRainfall(
    lat: number,
    lng: number,
    year: number,
    month: number,
  ): Promise<OracleReading> {
    const oracleReading = await this.fetchRainfallReading(
      lat,
      lng,
      year,
      month,
    );
    await this.persistReading(oracleReading);
    return oracleReading;
  }

  /** Fetch monthly average max temperature for a lat/lng coordinate without persisting it. */
  async fetchTemperatureReading(
    lat: number,
    lng: number,
    year: number,
    month: number,
  ): Promise<OracleReading> {
    const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
    const endDate = new Date(Date.UTC(year, month, 0));
    const endStr = `${year}-${String(month).padStart(2, "0")}-${endDate.getUTCDate()}`;
    const key = `temperature:${lat},${lng}:${year}-${String(month).padStart(2, "0")}`;

    const today = new Date();
    const isPastMonth =
      year < today.getUTCFullYear() ||
      (year === today.getUTCFullYear() && month < today.getUTCMonth() + 1);

    const url = isPastMonth
      ? `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lng}&daily=temperature_2m_max&start_date=${startDate}&end_date=${endStr}&timezone=UTC`
      : `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&daily=temperature_2m_max&start_date=${startDate}&end_date=${endStr}&timezone=UTC`;

    const res = await this.openMeteoBreaker.execute(() =>
      this.executeWithRateLimitBackoff(() =>
        axios.get<{
          daily: { temperature_2m_max: (number | null)[]; time: string[] };
        }>(url, { timeout: 10_000 }),
      ),
    );

    // Validate upstream response structure (#560).
    if (
      !res.data?.daily ||
      !Array.isArray(res.data.daily.temperature_2m_max) ||
      !Array.isArray(res.data.daily.time)
    ) {
      this.logger.error(
        `Open-Meteo returned unexpected response structure for temperature key=${key}`,
      );
      throw new ServiceUnavailableException(
        "Upstream temperature data has unexpected structure",
      );
    }

    const todayStr = today.toISOString().split("T")[0];
    const rawTemps = res.data.daily.temperature_2m_max;
    const times = res.data.daily.time;

    const temps = rawTemps.filter((v, idx): v is number => {
      if (v === null || v === undefined) return false;
      const date = times?.[idx];
      if (date && date > todayStr) return false;
      return true;
    });

    const avgTemp =
      temps.length > 0 ? temps.reduce((a, b) => a + b, 0) / temps.length : 0;

    const expectedDays = endDate.getUTCDate();
    const coverage = temps.length / expectedDays;
    const confidence = Math.round(coverage * 95);

    // Only validate observed data — an empty window legitimately yields 0 with
    // confidence 0 and is filtered by the worker's confidence gate.
    if (temps.length > 0) {
      for (const daily of temps) {
        this.assertWithinBounds("temperature", daily, key);
      }
      this.assertWithinBounds("temperature", avgTemp, key);
    }

    const oracleReading: OracleReading = {
      dataType: "weather",
      key,
      value: BigInt(Math.round(avgTemp * 1e7)).toString(),
      confidence,
      timestamp: Math.floor(Date.now() / 1000),
      source: "open-meteo",
    };

    return oracleReading;
  }

  /** Fetch monthly average max temperature for a lat/lng coordinate. Returns 7-decimal fixed point (°C * 10^7). */
  async fetchTemperature(
    lat: number,
    lng: number,
    year: number,
    month: number,
  ): Promise<OracleReading> {
    const oracleReading = await this.fetchTemperatureReading(
      lat,
      lng,
      year,
      month,
    );
    await this.persistReading(oracleReading);
    return oracleReading;
  }

  /** Fetch flight delay status without persisting it. */
  async fetchFlightDelayReading(
    flightNumber: string,
    date: string,
  ): Promise<OracleReading> {
    const apiKey = this.config.get<string>("AVIATIONSTACK_API_KEY");
    if (!apiKey) {
      this.logger.warn(
        "AVIATIONSTACK_API_KEY not set — flight delay oracle query failed",
      );
      throw new ServiceUnavailableException(
        "AviationStack API is not configured.",
      );
    }
    const url = `https://api.aviationstack.com/v1/flights?flight_iata=${flightNumber}&flight_date=${date}`;
    const res = await this.aviationStackBreaker.execute(() =>
      this.executeWithRateLimitBackoff(() =>
        axios.get<{
          data?: Array<{ departure?: { delay?: number | null; actual?: string | null } | null } | null>;
        }>(url, {
          timeout: 10_000,
          headers: {
            'Authorization': `Bearer ${apiKey}`
          }
        }),
      ),
    );
    const key = `flight:${flightNumber}:${date}`;

    // Validate upstream response structure (#560).
    if (!res.data || typeof res.data !== "object") {
      this.logger.error(
        `AviationStack returned non-object response for ${key}`,
      );
      throw new ServiceUnavailableException(
        "Upstream flight data has unexpected structure",
      );
    }
    if (!Array.isArray(res.data.data)) {
      this.logger.warn(
        `AviationStack returned unexpected response structure for ${key} — emitting NO_DATA with confidence 0`,
      );
      return {
        dataType: "flight",
        key,
        value: "0",
        confidence: 0,
        timestamp: Math.floor(Date.now() / 1000),
        source: "aviationstack",
        status: "NO_DATA",
      };
    }
    const flight = res.data.data[0];
    const delay = flight?.departure?.delay;

    // A missing flight or a null delay means "unknown", not "on time" (#171).
    // Emitting confidence 0 + NO_DATA keeps it out of the DB and off-chain
    // instead of masquerading as a genuine 0-minute delay.
    if (!flight || delay === null || delay === undefined) {
      this.logger.warn(
        `AviationStack returned no usable delay for ${key} — emitting NO_DATA with confidence 0`,
      );
      return {
        dataType: "flight",
        key,
        value: "0",
        confidence: 0,
        timestamp: Math.floor(Date.now() / 1000),
        source: "aviationstack",
        status: "NO_DATA",
      };
    }

    this.assertWithinBounds("delay", delay, key);

    const oracleReading: OracleReading = {
      dataType: "flight",
      key,
      value: BigInt(Math.round(delay * 1e7)).toString(),
      // A measured departure time (`actual`) is authoritative; a delay with
      // no actual time is derived from schedule/estimate, so it is less certain.
      confidence: flight?.departure?.actual ? 95 : 60,
      timestamp: Math.floor(Date.now() / 1000),
      source: "aviationstack",
      status: "OK",
    };

    return oracleReading;
  }

  /** Fetch flight delay status. Returns delay in minutes as 7-decimal fixed point. */
  async fetchFlightDelay(
    flightNumber: string,
    date: string,
  ): Promise<OracleReading> {
    const oracleReading = await this.fetchFlightDelayReading(
      flightNumber,
      date,
    );
    await this.persistReading(oracleReading);
    return oracleReading;
  }
}
