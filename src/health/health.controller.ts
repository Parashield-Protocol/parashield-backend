import { Controller, Get, Inject, Logger, HttpException, HttpStatus, Req } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiExtraModels } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { Request } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { StellarService } from '../stellar/stellar.service';
import { HealthResponseDto, HealthChecksDto, DatabaseCheckDto, StellarCheckDto, StellarNetworkCheckDto, QueueCheckDto, ExternalApisDto, ExternalApiCheckDto, DatabasePoolDto, DatabaseThroughputDto, RedisMemoryDto, WorkerHeartbeatDto, DatabaseReplicationDto } from './dto/health-response.dto';
import { WORKER_HEARTBEATS } from '../common/worker-heartbeat';

// #1020 — npm_package_version is only set when the process is launched via
// `npm run ...`; production runs `node dist/main` directly (see
// entrypoint.sh), so that env var is never set there and version always
// reported as "unknown". Read it straight from package.json instead.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const APP_VERSION: string = require('../../package.json').version ?? 'unknown';

// #191 — default floor below which the keeper account is considered too low
// to reliably keep paying transaction fees. Overridable via
// KEEPER_MIN_BALANCE_XLM for deployments with different fee/volume profiles.
const DEFAULT_KEEPER_MIN_BALANCE_XLM = 5;

// #338 — health checks are polled by load balancers/orchestrators expecting
// a response within 1-2s; the default 10s RPC timeout used elsewhere risked
// premature pod restarts whenever Horizon was merely slow, not down.
const HEALTH_CHECK_RPC_TIMEOUT_MS = 3000;

// #1076 — each dependency group below runs its own sequence of checks; some
// (e.g. the database group's several sequential queries) have no per-query
// timeout of their own. Bounding the whole group means one hung dependency
// degrades only its own section of the response instead of hanging /health
// entirely and blocking the other, healthy groups' results.
const HEALTH_GROUP_TIMEOUT_MS = 5000;

// Default replication lag threshold above which the database check is flagged
// as degraded. 50 MB is a reasonable ceiling for a parametric insurance backend
// where stale reads on claim/policy state must be bounded. Override via
// DB_REPLICATION_LAG_WARN_BYTES env var (bytes, integer).
const DEFAULT_REPLICATION_LAG_WARN_BYTES = 50 * 1024 * 1024; // 50 MB

// #471 — connection pool exhaustion monitoring. The max pool size mirrors
// PrismaService's own DATABASE_CONNECTION_LIMIT default (see
// src/prisma/prisma.service.ts) so the two stay in sync without duplicating
// config; operators overriding one should override the other identically.
// At >=90% of the pool's active connections, new queries are likely to start
// queuing for a free connection, so we flag it before requests actually fail.
const DEFAULT_DB_POOL_MAX_CONNECTIONS = 10;
const DEFAULT_DB_POOL_EXHAUSTION_WARN_PERCENT = 90;

// #426 — Lightweight probe URLs for external data providers.
// Open-Meteo: free API, no key — a minimal forecast request with a 1-day
//   window for the equator verifies HTTP reachability without side effects.
// AviationStack: key-gated — we send a minimal flights request; a 401/403
//   response still confirms the API endpoint itself is reachable (key
//   misconfiguration is surfaced separately via the `configured` flag).
const OPEN_METEO_HEALTH_URL =
  'https://api.open-meteo.com/v1/forecast?latitude=0&longitude=0&daily=precipitation_sum&forecast_days=1&timezone=UTC';
const AVIATIONSTACK_HEALTH_URL =
  'https://api.aviationstack.com/v1/flights?flight_iata=AA1&access_key=';

// #554 — Cache external API health check results for 30 seconds so load
// balancers polling every 5-10s don't trigger redundant outbound HTTP calls.
const EXTERNAL_API_CACHE_TTL_MS = 30_000;
const DB_THROUGHPUT_CACHE_TTL_MS = 10_000;

@ApiTags('health')
@Controller('health')
@ApiExtraModels(HealthResponseDto, HealthChecksDto, DatabaseCheckDto, StellarCheckDto, StellarNetworkCheckDto, QueueCheckDto, ExternalApisDto, ExternalApiCheckDto, DatabasePoolDto, DatabaseThroughputDto, RedisMemoryDto, WorkerHeartbeatDto, DatabaseReplicationDto)
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  // Simple in-memory cache for external API probe results.
  private externalApiCache: {
    timestamp: number;
    openMeteoStatus: 'ok' | 'error';
    openMeteoError?: string;
    aviationStackStatus: 'ok' | 'error';
    aviationStackError?: string;
    aviationStackConfigured: boolean;
  } | null = null;

  // #559 — Cache Redis memory info to avoid re-parsing INFO output on every
  // health check. Redis memory stats change slowly; 30s is plenty for ops
  // monitoring while eliminating redundant GC pressure from string splitting.
  private redisMemoryCache: {
    timestamp: number;
    used: string;
    peak: string;
    maxmemory: string;
    usedBytes: number;
    maxBytes: number;
  } | null = null;
  private dbThroughputCache: { timestamp: number; value: { commits: number; rollbacks: number; conflicts: number } } | null = null;

  // #744 / #865 — Cache the full health response to prevent connection churn
  // and slow cold-cache responses under load balancer probes (15s fresh TTL,
  // 60s stale-while-revalidate window with single-flight background refresh).
  private static readonly HEALTH_RESPONSE_CACHE_TTL_MS = 15_000;
  private static readonly HEALTH_RESPONSE_STALE_TTL_MS = 60_000;
  private healthResponseCache: { timestamp: number; body: HealthResponseDto } | null = null;
  private healthRefreshInFlight: Promise<HealthResponseDto> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly stellar: StellarService,
    private readonly config: ConfigService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
  ) {}

  /**
   * #544 — an unreachable Redis can leave commands queued indefinitely rather
   * than rejecting, which would hang the endpoint. Every Redis call is bounded
   * so a failure surfaces as queue status 'error' within the probe timeout.
   */
  private async withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = HEALTH_CHECK_RPC_TIMEOUT_MS): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * #546 — detailed health output (pool sizes, Redis memory, worker names,
   * replication lag, versions) is only for callers presenting the operator
   * API key; everyone else gets overall and per-component status.
   */
  private isAdminRequest(req: Request | undefined): boolean {
    const configuredKey =
      this.config.get<string>('ORACLE_OPERATOR_API_KEY') ?? this.config.get<string>('ADMIN_API_KEY');
    const header = req?.headers?.['x-api-key'] ?? req?.headers?.['x-admin-api-key'];
    const provided = Array.isArray(header) ? header[0] : header;
    if (!configuredKey || !provided) return false;
    const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
    return timingSafeEqual(digest(provided), digest(configuredKey));
  }

  private toPublicChecks(checks: any): any {
    return {
      database: { status: checks.database.status },
      stellar: { status: checks.stellar.status },
      queue: { status: checks.queue.status },
      externalApis: {
        openMeteo: { status: checks.externalApis.openMeteo.status },
        ...(checks.externalApis.aviationStack
          ? { aviationStack: { status: checks.externalApis.aviationStack.status } }
          : {}),
      },
    };
  }

  private sanitizeErrorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    
    // Only redact messages that actually contain credential patterns like 
    // "://user:pass@" rather than just the word "connection" or "credentials"
    // which are useful for debugging.
    const credentialPattern = /:[^:]*@/; // Matches patterns like :password@host
    if (credentialPattern.test(message)) {
      return 'Service dependency unavailable';
    }
    
    // Redact messages containing explicit credential keywords in suspicious contexts
    if (/password\s*[:=]/i.test(message) || /credentials\s*[:=]/i.test(message)) {
      return 'Service dependency unavailable';
    }
    
    if (message.includes('timeout') || message.includes('ECONNREFUSED')) {
      return 'Connection timeout or refused';
    }
    if (message.length > 100) {
      return 'An error occurred';
    }
    return message;
  }

  private getStatusFormat(acceptHeader: string | undefined): 'standard' | 'springboot' {
    if (acceptHeader?.includes('application/vnd.spring-boot.actuator')) {
      return 'springboot';
    }
    return 'standard';
  }

  private transformStatusFormat(
    body: HealthResponseDto,
    format: 'standard' | 'springboot',
  ): any {
    if (format === 'springboot') {
      return {
        ...body,
        status: body.status === 'ok' ? 'UP' : 'DOWN',
      };
    }
    return body;
  }

  /**
   * GET /api/v1/health
   * Returns service health status including DB, Stellar, queue, and external
   * API dependency connectivity checks.
   *
   * Status codes:
   * - 200: All systems healthy
   * - 503: One or more dependencies are unavailable (DB, Stellar RPC, keeper,
   *        Redis, a stale background worker heartbeat, Open-Meteo, or AviationStack)
   */
  @Get()
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: 'Check service health and dependency connectivity' })
  @ApiResponse({ status: 200, description: 'All systems healthy', type: HealthResponseDto })
  @ApiResponse({ status: 503, description: 'Service degraded (one or more dependencies unavailable)', type: HealthResponseDto })
  async check(@Req() req?: Request): Promise<HealthResponseDto> {
    const isAdmin = this.isAdminRequest(req);
    const acceptHeader = Array.isArray(req?.headers?.['accept'])
      ? req?.headers?.['accept'][0]
      : req?.headers?.['accept'];
    if (!isAdmin && this.healthResponseCache) {
      const ageMs = Date.now() - this.healthResponseCache.timestamp;
      if (ageMs < HealthController.HEALTH_RESPONSE_CACHE_TTL_MS) {
        return this.healthResponseCache.body;
      }
      if (ageMs < HealthController.HEALTH_RESPONSE_STALE_TTL_MS) {
        const staleBody = this.healthResponseCache.body;
        if (!this.healthRefreshInFlight) {
          this.healthRefreshInFlight = this.executeHealthCheck(false, acceptHeader)
            .catch((err) => {
              this.logger.warn(
                `Background health refresh failed: ${err instanceof Error ? err.message : String(err)}`,
              );
              return staleBody;
            })
            .finally(() => {
              this.healthRefreshInFlight = null;
            });
        }
        return staleBody;
      }
    }

    if (!isAdmin) {
      if (!this.healthRefreshInFlight) {
        this.healthRefreshInFlight = this.executeHealthCheck(false, acceptHeader).finally(() => {
          this.healthRefreshInFlight = null;
        });
      }
      return this.healthRefreshInFlight;
    }

    return this.executeHealthCheck(true, acceptHeader);
  }

  private async executeHealthCheck(isAdmin: boolean, acceptHeader?: string): Promise<HealthResponseDto> {

    const startTime = Date.now();
    let dbStatus: 'ok' | 'error' = 'ok';
    let dbError: string | undefined;
    let dbPool: { active: number; idle: number; waiting: number; max: number; poolTimeout?: number; connectTimeout?: number; utilizationPercent: number; exhausted: boolean; prismaMetrics?: unknown } | undefined;
    let stellarStatus: 'ok' | 'error' = 'ok';
    let stellarError: string | undefined;
    let keeperBalanceXlm: string | undefined;
    // #441 — Direct Soroban RPC connectivity check fields
    let stellarRpcStatus: 'ok' | 'error' = 'ok';
    let stellarRpcLatencyMs: number | undefined;
    let stellarRpcLedger: number | undefined;
    // #474 — Stellar network operational status
    let stellarNetwork: { status: 'ok' | 'error'; rpcHealth?: string; protocolVersion?: number; passphraseMatches?: boolean } | undefined;
    let queueStatus: 'ok' | 'error' = 'ok';
    let queueError: string | undefined;

    // #426 — external API dependency statuses
    let openMeteoStatus: 'ok' | 'error' = 'ok';
    let openMeteoError: string | undefined;
    let aviationStackStatus: 'ok' | 'error' = 'ok';
    let aviationStackError: string | undefined;
    let aviationStackConfigured: boolean | undefined;

    // #545 — the four dependency groups below are independent, so they run in
    // parallel; each group keeps its own checks in their original order.
    let queueDepths: Record<string, number> | undefined;
    let workerHeartbeats: Record<string, { status: 'ok' | 'stale'; lastRunAt?: string }> | undefined;
    let redisMemory: { used: string; peak: string; maxmemory: string; usagePercent?: number } | undefined;
    let dbThroughput: { commits: number; rollbacks: number; conflicts: number } | undefined;
    let dbReplication: DatabaseReplicationDto | undefined;

    await Promise.all([
      // Database
      this.withTimeout(
        (async () => {
        try {
          await this.prisma.$queryRaw`SELECT 1`;
        } catch (err) {
          dbStatus = 'error';
          const errorMsg = err instanceof Error ? err.message : String(err);
          dbError = this.sanitizeErrorMessage(err);
          this.logger.error(`Health check DB query failed: ${errorMsg}`);
        }

        // #444/#471 — connection pool health: query pg_stat_activity so load
        // balancers can alert on pool exhaustion before queries start queuing or
        // timing out. `active` is compared against the pool's configured max size
        // to compute a utilization percentage; crossing the warning threshold
        // marks the database check degraded so it surfaces the same way other
        // dependency failures do, instead of only being visible as raw counts an
        // operator has to interpret themselves.
        try {
          const rows = await this.prisma.$queryRaw<Array<{ state: string; count: bigint }>>`
            SELECT state, COUNT(*)::int AS count
            FROM pg_stat_activity
            WHERE datname = current_database()
            GROUP BY state
          `;
          const active  = Number(rows.find(r => r.state === 'active')?.count  ?? 0);
          const idle    = Number(rows.find(r => r.state === 'idle')?.count    ?? 0);
          const waiting = Number(rows.find(r => r.state === 'idle in transaction (aborted)')?.count ?? 0);

          const effectiveLimit = this.prisma.poolConfig?.connectionLimit ?? Number(
            this.config.get<string>('DATABASE_CONNECTION_LIMIT') ?? DEFAULT_DB_POOL_MAX_CONNECTIONS,
          );
          const poolTimeout = this.prisma.poolConfig?.poolTimeout ?? Number(
            this.config.get<string>('DATABASE_POOL_TIMEOUT') ?? 10,
          );
          const connectTimeout = this.prisma.poolConfig?.connectTimeout ?? Number(
            this.config.get<string>('DATABASE_CONNECT_TIMEOUT') ?? 5,
          );
          const maxConnections = effectiveLimit;
          const warnPercent = Number(
            this.config.get<string>('DB_POOL_EXHAUSTION_WARN_PERCENT') ?? DEFAULT_DB_POOL_EXHAUSTION_WARN_PERCENT,
          );
          const utilizationPercent = maxConnections > 0 ? Math.round((active / maxConnections) * 100) : 0;
          const exhausted = utilizationPercent >= warnPercent;
          const prismaMetrics = await this.prisma.getMetrics();

          dbPool = {
            active,
            idle,
            waiting,
            max: maxConnections,
            poolTimeout,
            connectTimeout,
            utilizationPercent,
            exhausted,
            prismaMetrics: prismaMetrics ?? undefined,
          };

          if (exhausted) {
            dbStatus = 'error';
            const poolMsg = `Connection pool exhausted`;
            dbError = dbError ? `${dbError}; ${poolMsg}` : poolMsg;
            this.logger.error(`Health check: Connection pool utilization ${utilizationPercent}% (${active}/${maxConnections} active) meets or exceeds the exhaustion warning threshold of ${warnPercent}%`);
          }
        } catch {
          // Non-fatal: pg_stat_activity may be restricted on managed databases.
        }


        // #463 — Database transaction throughput monitoring
        // Track database transaction rate to detect performance degradation.
        // pg_stat_database provides commit/rollback counters; delta between
        // health checks gives throughput. Performance issues surface as
        // declining commit rates or rising rollback ratios.
        try {
          const now = Date.now();
          if (this.dbThroughputCache && now - this.dbThroughputCache.timestamp < DB_THROUGHPUT_CACHE_TTL_MS) {
            dbThroughput = this.dbThroughputCache.value;
          } else {
            const [stats] = await this.prisma.$queryRaw<Array<{ xact_commit: bigint; xact_rollback: bigint; conflicts: bigint }>>`
              SELECT xact_commit, xact_rollback, conflicts FROM pg_stat_database WHERE datname = current_database()`;
            if (stats) {
              dbThroughput = { commits: Number(stats.xact_commit), rollbacks: Number(stats.xact_rollback), conflicts: Number(stats.conflicts) };
              this.dbThroughputCache = { timestamp: now, value: dbThroughput };
            }
          }
        } catch (err) {
          this.logger.warn(`Failed to fetch database throughput stats: ${err instanceof Error ? err.message : String(err)}`);
        }

        // Replication lag monitoring — detect stale reads before they affect
        // claim/policy decisions. We query pg_stat_replication (primary-side view)
        // for streaming standbys' write/replay lag. On standby nodes we fall back
        // to pg_last_wal_receive_lsn vs pg_last_wal_replay_lsn. On a non-replicated
        // primary with no connected standbys both queries succeed but return no rows,
        // which we surface as lagBytes=0, standbyCount=0 (healthy — no replication
        // means no lag, but the operator should be aware). The check is non-fatal
        // (pg_stat_replication may be restricted on managed databases) but will
        // mark dbStatus='error' when lag exceeds DB_REPLICATION_LAG_WARN_BYTES.
        try {
          const lagWarnBytes = Number(
            this.config.get<string>('DB_REPLICATION_LAG_WARN_BYTES') ?? DEFAULT_REPLICATION_LAG_WARN_BYTES,
          );

          // pg_stat_replication is only populated on the primary and only when at
          // least one standby is streaming. write_lag / replay_lag are INTERVAL
          // values (PostgreSQL ≥ 10); we extract epoch seconds via EXTRACT.
          const replicationRows = await this.prisma.$queryRaw<
            Array<{
              write_lag_seconds: number | null;
              replay_lag_seconds: number | null;
              sent_lsn: string;
              write_lsn: string;
              replay_lsn: string;
              lag_bytes: bigint;
            }>
          >`
            SELECT
              EXTRACT(EPOCH FROM write_lag)::float   AS write_lag_seconds,
              EXTRACT(EPOCH FROM replay_lag)::float  AS replay_lag_seconds,
              sent_lsn::text,
              write_lsn::text,
              replay_lsn::text,
              (pg_wal_lsn_diff(sent_lsn, replay_lsn))::bigint AS lag_bytes
            FROM pg_stat_replication
          `;

          if (replicationRows.length > 0) {
            // Aggregate across all standbys: take the worst (max) lag.
            const maxLagBytes = replicationRows.reduce(
              (max, row) => Math.max(max, Number(row.lag_bytes ?? 0)),
              0,
            );
            const maxLagSeconds = replicationRows.reduce(
              (max, row) => Math.max(max, Number(row.replay_lag_seconds ?? row.write_lag_seconds ?? 0)),
              0,
            );
            const lagExceedsThreshold = maxLagBytes > lagWarnBytes;

            dbReplication = {
              lagBytes:            maxLagBytes,
              lagSeconds:          maxLagSeconds,
              standbyCount:        replicationRows.length,
              lagExceedsThreshold,
            };

            if (lagExceedsThreshold) {
              dbStatus = 'error';
              const lagMB = (maxLagBytes / (1024 * 1024)).toFixed(1);
              dbError = dbError
                ? `${dbError}; Replication lag ${lagMB} MB exceeds threshold of ${(lagWarnBytes / (1024 * 1024)).toFixed(1)} MB`
                : `Replication lag ${lagMB} MB exceeds threshold of ${(lagWarnBytes / (1024 * 1024)).toFixed(1)} MB`;
              this.logger.error(`Health check: ${dbError}`);
            }
          } else {
            // No streaming standbys connected — either a standalone primary or a
            // standby where pg_stat_replication is empty. Try the standby-side view.
            const standbyRows = await this.prisma.$queryRaw<
              Array<{ receive_lsn: string | null; replay_lsn: string | null; lag_bytes: bigint | null }>
            >`
              SELECT
                pg_last_wal_receive_lsn()::text  AS receive_lsn,
                pg_last_wal_replay_lsn()::text   AS replay_lsn,
                pg_wal_lsn_diff(
                  COALESCE(pg_last_wal_receive_lsn(), '0/0'),
                  COALESCE(pg_last_wal_replay_lsn(),  '0/0')
                )::bigint AS lag_bytes
            `;

            const standbyLagBytes = Number(standbyRows[0]?.lag_bytes ?? 0);
            const lagExceedsThreshold = standbyLagBytes > lagWarnBytes;

            dbReplication = {
              lagBytes:            standbyLagBytes,
              lagSeconds:          null,
              standbyCount:        0,
              lagExceedsThreshold,
            };

            if (lagExceedsThreshold) {
              dbStatus = 'error';
              const lagMB = (standbyLagBytes / (1024 * 1024)).toFixed(1);
              dbError = dbError
                ? `${dbError}; Standby replication lag ${lagMB} MB exceeds threshold`
                : `Standby replication lag ${lagMB} MB exceeds threshold`;
              this.logger.error(`Health check: ${dbError}`);
            }
          }
        } catch (err) {
          // Non-fatal: pg_stat_replication and pg_last_wal_receive_lsn may be
          // restricted on managed databases (RDS, Cloud SQL, etc.) or not
          // applicable (SQLite/test environments). Log and continue.
          const code = (err as { code?: string })?.code;
          const message = err instanceof Error ? err.message : String(err);
          if (code === '42501') this.logger.warn(`Database replication stats unavailable due to insufficient privileges: ${message}`);
          else this.logger.warn(`Failed to fetch database replication stats: ${message}`);
        }
        })(),
        'Database health checks',
        HEALTH_GROUP_TIMEOUT_MS,
      ).catch((err: unknown) => {
        dbStatus = 'error';
        const message = this.sanitizeErrorMessage(err);
        dbError = dbError ? `${dbError}; ${message}` : message;
        this.logger.error(`Health check: database group timed out or failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
      // Stellar
      this.withTimeout(
        (async () => {
        // #441 — Direct Stellar RPC (Soroban) connectivity check.
        // getLatestLedger is the lightest available probe: it requires no
        // authentication, touches no account state, and always succeeds when
        // the RPC node is reachable. We record latency so ops can distinguish
        // a slow node from a fully unreachable one. A failure here is fatal
        // (stellarStatus → 'error') because contract invocations — claims,
        // policy submissions, oracle writes — all depend on the Soroban RPC.
        try {
          const rpcProbe = await this.stellar.checkRpcConnectivity(HEALTH_CHECK_RPC_TIMEOUT_MS);
          stellarRpcLatencyMs = rpcProbe.latencyMs;
          stellarRpcLedger    = rpcProbe.ledger;
        } catch (err) {
          stellarRpcStatus = 'error';
          stellarStatus    = 'error';
          const errorMsg = err instanceof Error ? err.message : String(err);
          stellarError     = `Stellar RPC unreachable`;
          this.logger.error(`Health check: Stellar RPC unreachable: ${errorMsg}`);
        }

        // #474 — Stellar network status check. Reachability (above) doesn't
        // tell us the network is actually operational: an RPC node can answer
        // getLatestLedger while it has stopped ingesting ledgers (network halt,
        // node fallen behind) or while pointed at the wrong network. Either way
        // every contract call would fail, so both mark stellar as degraded.
        try {
          const net = await this.stellar.checkNetworkStatus(HEALTH_CHECK_RPC_TIMEOUT_MS);
          stellarNetwork = {
            status: net.healthy ? 'ok' : 'error',
            rpcHealth: net.rpcHealth,
            protocolVersion: net.protocolVersion,
            passphraseMatches: net.passphraseMatches,
          };
          if (!net.healthy) {
            stellarStatus = 'error';
            const netMsg = `Stellar network not operational`;
            stellarError = stellarError ? `${stellarError}; ${netMsg}` : netMsg;
            const detailedMsg = !net.passphraseMatches
              ? 'Stellar RPC is serving a different network than the configured STELLAR_NETWORK'
              : `Stellar network not operational: RPC health is "${net.rpcHealth}"`;
            this.logger.error(`Health check: ${detailedMsg}`);
          }
        } catch (err) {
          stellarNetwork = { status: 'error' };
          stellarStatus = 'error';
          const errorMsg = err instanceof Error ? err.message : String(err);
          const netMsg = `Stellar network status check failed`;
          stellarError = stellarError ? `${stellarError}; ${netMsg}` : netMsg;
          this.logger.error(`Health check: Stellar network status check failed: ${errorMsg}`);
        }

        try {
          keeperBalanceXlm = await this.stellar.getAccountBalance(
            this.stellar.keeperPublicKey,
            HEALTH_CHECK_RPC_TIMEOUT_MS,
            // One Horizon attempt: retries would multiply probe latency (#338).
            1,
          );

          // #191 — RPC reachability alone isn't enough: a keeper account
          // drained of XLM would still answer this call successfully (with a
          // low/zero balance) while every real claim/policy submission fails
          // to cover its transaction fee. Flag degraded once balance drops
          // below a configurable floor, not just on outright RPC failure.
          const minBalance = Number(
            this.config.get<string>('KEEPER_MIN_BALANCE_XLM') ?? DEFAULT_KEEPER_MIN_BALANCE_XLM,
          );
          if (Number(keeperBalanceXlm) < minBalance) {
            stellarStatus = 'error';
            stellarError  = `Keeper balance insufficient`;
            this.logger.error(`Health check: Keeper balance ${keeperBalanceXlm} XLM is below the minimum floor of ${minBalance} XLM`);
          }
        } catch (err) {
          stellarStatus = 'error';
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.logger.error(`Health check Stellar keeper/Horizon failed: ${errorMsg}`);
        }
        })(),
        'Stellar health checks',
        HEALTH_GROUP_TIMEOUT_MS,
      ).catch((err: unknown) => {
        stellarStatus = 'error';
        const message = this.sanitizeErrorMessage(err);
        stellarError = stellarError ? `${stellarError}; ${message}` : message;
        this.logger.error(`Health check: Stellar group timed out or failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
      // Redis / queue
      this.withTimeout(
        (async () => {
        // #403 — Redis/message queue connectivity check.
        // Background workers (claims, oracle) rely on Redis for job queuing and
        // distributed throttle storage; a silent Redis failure means those jobs
        // stop processing without any observable API-layer error. A PING here
        // surfaces the failure in the health endpoint so load balancers and
        // on-call alerts can react before users notice stuck claims or policies.
        try {
          const pong = await this.withTimeout(this.redis.ping(), 'Redis PING');
          if (pong !== 'PONG') {
            queueStatus = 'error';
            queueError  = `Redis connectivity issue`;
            this.logger.error(`Health check: Redis PING returned unexpected response: ${pong}`);
          } else {
            // #421 — Report waiting job counts for known Bull queues so ops can
            // detect build-up before processing latency becomes user-visible.
            // #695 — verify active Redis connectivity via PING before querying queue keys
            await this.withTimeout(this.redis.ping(), 'Redis PING');

            const queueNames = (this.config.get<string>('HEALTH_QUEUE_NAMES') ?? 'claims,oracle')
              .split(',')
              .map(n => n.trim())
              .filter(Boolean);
            const depths = await Promise.all(
              queueNames.map(async (name) => [name, await this.withTimeout(this.redis.llen(`bull:${name}:wait`), 'Redis LLEN')] as [string, number]),
            );
            queueDepths = Object.fromEntries(depths);
          }
        } catch (err) {
          queueStatus = 'error';
          const errorMsg = err instanceof Error ? err.message : String(err);
          queueError  = this.sanitizeErrorMessage(err);
          this.logger.error(`Health check Redis failed: ${errorMsg}`);
        }

        // Background worker (cron consumer) heartbeat check.
        // This repo's "consumers" are @Cron jobs (ClaimsWorker, OracleWorker,
        // AuthCleanupWorker), not a real Bull/BullMQ queue — the queueDepths
        // probe above reads `bull:*:wait` lists that nothing in this codebase
        // ever writes to, so it can't detect a stuck or crashed worker. Each
        // worker instead writes a heartbeat to Redis at the end of every
        // successful tick (see WORKER_HEARTBEATS); a missing key means the
        // worker hasn't completed a run within ~2x its expected interval.
        try {
          const workerNames = Object.keys(WORKER_HEARTBEATS) as Array<keyof typeof WORKER_HEARTBEATS>;
          const values = await this.withTimeout(this.redis.mget(...workerNames.map((name) => WORKER_HEARTBEATS[name].key)), 'Redis MGET');
          workerHeartbeats = Object.fromEntries(
            workerNames.map((name, i) => {
              const lastRunAt = values[i] ?? undefined;
              return [name, lastRunAt ? { status: 'ok' as const, lastRunAt } : { status: 'stale' as const }];
            }),
          );
          const staleWorkers = workerNames.filter((name) => workerHeartbeats![name].status === 'stale');
          if (staleWorkers.length > 0) {
            queueStatus = 'error';
            const staleMsg = `Stale worker heartbeat(s): ${staleWorkers.join(', ')}`;
            queueError  = queueError ? `${queueError}; ${staleMsg}` : staleMsg;
            this.logger.error(`Health check: ${staleMsg}`);
          }
        } catch (err) {
          this.logger.warn(`Failed to fetch worker heartbeats: ${err instanceof Error ? err.message : String(err)}`);
        }

        // #466/#559 — Redis memory usage monitoring, cached for 30s to avoid
        // re-parsing INFO output on every health check.
        try {
          const now = Date.now();
          let used: string, peak: string, maxmemory: string, usedBytes: number, maxBytes: number;

          if (this.redisMemoryCache && (now - this.redisMemoryCache.timestamp) < EXTERNAL_API_CACHE_TTL_MS) {
            ({ used, peak, maxmemory, usedBytes, maxBytes } = this.redisMemoryCache);
          } else {
            const memInfo = await this.withTimeout(this.redis.info('memory'), 'Redis INFO');
            const lines = memInfo.split('\r\n');
            used = lines.find(l => l.startsWith('used_memory_human:'))?.split(':')[1] || 'unknown';
            peak = lines.find(l => l.startsWith('used_memory_peak_human:'))?.split(':')[1] || 'unknown';
            maxmemory = lines.find(l => l.startsWith('maxmemory_human:'))?.split(':')[1] || 'unknown';
            usedBytes = parseInt(lines.find(l => l.startsWith('used_memory:'))?.split(':')[1] || '0');
            maxBytes = parseInt(lines.find(l => l.startsWith('maxmemory:'))?.split(':')[1] || '0');
            this.redisMemoryCache = { timestamp: now, used, peak, maxmemory, usedBytes, maxBytes };
          }

          redisMemory = { used, peak, maxmemory };
          if (maxBytes > 0) {
            redisMemory.usagePercent = Math.round((usedBytes / maxBytes) * 100);
          }
        } catch (err) {
          this.logger.warn(`Failed to fetch Redis memory info: ${err instanceof Error ? err.message : String(err)}`);
        }
        })(),
        'Redis/queue health checks',
        HEALTH_GROUP_TIMEOUT_MS,
      ).catch((err: unknown) => {
        queueStatus = 'error';
        const message = this.sanitizeErrorMessage(err);
        queueError = queueError ? `${queueError}; ${message}` : message;
        this.logger.error(`Health check: Redis/queue group timed out or failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
      // External APIs
      this.withTimeout(
        (async () => {
        // #554 — External API checks are cached for 30s so load balancers polling
        // every 5-10s don't trigger redundant outbound HTTP calls.
        const now = Date.now();
        if (this.externalApiCache && (now - this.externalApiCache.timestamp) < EXTERNAL_API_CACHE_TTL_MS) {
          openMeteoStatus = this.externalApiCache.openMeteoStatus;
          openMeteoError = this.externalApiCache.openMeteoError;
          aviationStackStatus = this.externalApiCache.aviationStackStatus;
          aviationStackError = this.externalApiCache.aviationStackError;
          aviationStackConfigured = this.externalApiCache.aviationStackConfigured;
        } else {
          // #426 — Open-Meteo reachability check.
          // Open-Meteo is a free API with no authentication requirement. A minimal
          // forecast request (1-day window at lat/lng 0,0) confirms HTTP reachability
          // without consuming any quota. Any non-2xx response or network error is
          // flagged as degraded — oracle rainfall and temperature feeds will fail.
          try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), HEALTH_CHECK_RPC_TIMEOUT_MS);
            try {
              const res = await fetch(OPEN_METEO_HEALTH_URL, { signal: controller.signal });
              if (!res.ok) {
                openMeteoStatus = 'error';
                openMeteoError  = `External API unavailable`;
                this.logger.error(`Health check: Open-Meteo responded with HTTP ${res.status}`);
              }
            } finally {
              clearTimeout(timeout);
            }
          } catch (err) {
            openMeteoStatus = 'error';
            const errorMsg = err instanceof Error ? err.message : String(err);
            openMeteoError  = this.sanitizeErrorMessage(err);
            this.logger.error(`Health check Open-Meteo failed: ${errorMsg}`);
          }

          // AviationStack reachability check.
          // Key-gated API: if no key is configured we still probe the endpoint
          // (with an empty access_key) so a 401/403 response confirms the API
          // itself is reachable, distinct from key misconfiguration which is
          // surfaced separately via the `configured` flag. Any network error or
          // 5xx/timeout is flagged as degraded — flight delay oracle reads will fail.
          aviationStackConfigured = !!this.config.get<string>('AVIATIONSTACK_API_KEY');
          try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), HEALTH_CHECK_RPC_TIMEOUT_MS);
            try {
              const res = await fetch(AVIATIONSTACK_HEALTH_URL, { signal: controller.signal });
              if (res.status >= 500) {
                aviationStackStatus = 'error';
                aviationStackError  = `External API unavailable`;
                this.logger.error(`Health check: AviationStack responded with HTTP ${res.status}`);
              }
            } finally {
              clearTimeout(timeout);
            }
          } catch (err) {
            aviationStackStatus = 'error';
            const errorMsg = err instanceof Error ? err.message : String(err);
            aviationStackError  = this.sanitizeErrorMessage(err);
            this.logger.error(`Health check AviationStack failed: ${errorMsg}`);
          }

          this.externalApiCache = {
            timestamp: now,
            openMeteoStatus,
            openMeteoError,
            aviationStackStatus,
            aviationStackError,
            aviationStackConfigured,
          };
        }
        })(),
        'External API health checks',
        HEALTH_GROUP_TIMEOUT_MS,
      ).catch((err: unknown) => {
        openMeteoStatus = 'error';
        aviationStackStatus = 'error';
        const message = this.sanitizeErrorMessage(err);
        openMeteoError = openMeteoError ? `${openMeteoError}; ${message}` : message;
        this.logger.error(`Health check: external API group timed out or failed: ${err instanceof Error ? err.message : String(err)}`);
      }),
    ]);


    const checks = {
      database: {
        status: dbStatus,
        ...(dbPool !== undefined ? { pool: dbPool } : {}),
        ...(dbThroughput !== undefined ? { throughput: dbThroughput } : {}),
        ...(dbReplication !== undefined ? { replication: dbReplication } : {}),
        ...(dbError ? { error: dbError } : {}),
      },
      stellar: {
        status: stellarStatus,
        rpcStatus: stellarRpcStatus,
        ...(stellarRpcLatencyMs !== undefined ? { rpcLatencyMs: stellarRpcLatencyMs } : {}),
        ...(stellarRpcLedger !== undefined ? { rpcLedger: stellarRpcLedger } : {}),
        ...(stellarNetwork !== undefined ? { network: stellarNetwork } : {}),
        ...(keeperBalanceXlm !== undefined ? { keeperBalanceXlm } : {}),
        ...(stellarError ? { error: stellarError } : {}),
      },
      queue: {
        status: queueStatus,
        ...(queueDepths !== undefined ? { depth: queueDepths } : {}),
        ...(redisMemory !== undefined ? { memory: redisMemory } : {}),
        ...(workerHeartbeats !== undefined ? { workers: workerHeartbeats } : {}),
        ...(queueError ? { error: queueError } : {}),
      },
      externalApis: {
        openMeteo: {
          status: openMeteoStatus,
          ...(openMeteoError ? { error: openMeteoError } : {}),
        },
        ...(aviationStackConfigured !== undefined
          ? {
              aviationStack: {
                status: aviationStackStatus,
                configured: aviationStackConfigured,
                ...(aviationStackError ? { error: aviationStackError } : {}),
              },
            }
          : {}),
      },
    };

    const healthy =
      dbStatus === 'ok' &&
      stellarStatus === 'ok' &&
      queueStatus === 'ok' &&
      openMeteoStatus === 'ok' &&
      aviationStackStatus === 'ok';

    const detailed = isAdmin;

    const body: HealthResponseDto = {
      status:    healthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      service:   'parashield-api',
      version:   this.config.get<string>('npm_package_version') ?? process.env.npm_package_version ?? APP_VERSION,
      commitSha: this.config.get<string>('GIT_COMMIT_SHA') ?? process.env.GIT_COMMIT_SHA ?? 'unknown',
      responseTimeMs: Date.now() - startTime,
      uptimeMs: Math.round(process.uptime() * 1000),
      ...(detailed
        ? {
            versions: {
              database: this.config.get<string>('DATABASE_VERSION') ?? 'PostgreSQL',
              redis: this.config.get<string>('REDIS_VERSION') ?? 'Redis',
              stellarSdk: this.config.get<string>('STELLAR_SDK_VERSION') ?? '13.0.0',
            },
          }
        : {}),
      checks: (detailed ? checks : this.toPublicChecks(checks)) as any,
    } as HealthResponseDto;

    const statusFormat = this.getStatusFormat(acceptHeader);
    const responseBody = this.transformStatusFormat(body, statusFormat);

    // #744 — Cache the response for subsequent probes (only non-admin, healthy).
    if (!isAdmin && healthy) {
      this.healthResponseCache = { timestamp: Date.now(), body: responseBody as HealthResponseDto };
    }

    if (!healthy) {
      throw new HttpException(responseBody, HttpStatus.SERVICE_UNAVAILABLE);
    }

    return responseBody as HealthResponseDto;
  }
}
