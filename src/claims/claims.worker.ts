import { Injectable, Inject, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { PolicyStatus } from '@prisma/client';
import type Redis from 'ioredis';
import { ClaimsService, CLAIM_RESULT } from './claims.service';
import { PrismaService } from '../prisma/prisma.service';
import { PolicyService, ProductSummary } from '../policy/policy.service';
import { transition } from '../policy/policy-status.machine';
import { StatusEventsService } from '../common/events/status-events.service';
import { recordWorkerHeartbeat } from '../common/worker-heartbeat';
import { DistributedLockService } from '../redis/distributed-lock.service';

const BATCH_SIZE = 10;
const PRODUCTS_PAGE_SIZE = 100;
// #855 — expiring policies are read in pages of this size, not all at once.
const EXPIRING_PAGE_SIZE = 500;
// #1037 — the active-products map is loaded once per tick and reused for every
// batch, so a product threshold can be at most this stale while a tick runs.
// Ticks are bounded by this window: the map is reloaded when it is exceeded.
const PRODUCTS_STALENESS_WINDOW_MS = 5 * 60 * 1000;

// Returns a promise that resolves after `ms` milliseconds.
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Jitter delay between batches: uniform random in [minMs, maxMs].
const jitterMs = (minMs: number, maxMs: number) =>
  minMs + Math.floor(Math.random() * (maxMs - minMs + 1));

/**
 * ClaimsWorker — periodically scans for expiring policies and triggers auto-processing.
 *
 * Scans ACTIVE policies whose endTime falls within the next hour. Trigger
 * evaluation only runs after endTime (PendingFinalPeriod until then) so the
 * full period's oracle data is available before any terminal decision.
 *
 * Each tick first recovers policies stuck in PROCESSING (#486) — see
 * ClaimsService.recoverStuckProcessingPolicies.
 *
 * Policies are processed in batches of BATCH_SIZE with a random 1–5 s jitter between
 * batches to avoid saturating the Soroban RPC node when many policies expire at once.
 */
@Injectable()
export class ClaimsWorker {
  private readonly logger = new Logger(ClaimsWorker.name);
  private readonly lockService: DistributedLockService;

  constructor(
    private readonly claims: ClaimsService,
    private readonly prisma: PrismaService,
    private readonly policyService: PolicyService,
    private readonly statusEvents: StatusEventsService,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    @Optional() lockService?: DistributedLockService,
    @Optional() private readonly configService?: ConfigService,
  ) {
    this.lockService = lockService ?? new DistributedLockService(this.redis);
  }

  private async recordHeartbeat(): Promise<void> {
    await recordWorkerHeartbeat(this.redis, 'claims').catch((err) =>
      this.logger.warn(`Failed to record worker heartbeat: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  // getActiveProducts() is paginated (max 100 per page), so page through the
  // whole catalogue — a single call would silently miss products past page 1
  // and push those policies back onto the per-policy getProductById path.
  private async loadActiveProductsMap(): Promise<Map<string, ProductSummary>> {
    const productsMap = new Map<string, ProductSummary>();
    for (let page = 1; ; page++) {
      const { data, total } = await this.policyService.getActiveProducts(page, PRODUCTS_PAGE_SIZE, {
        skipCache: true,
      });
      for (const product of data) productsMap.set(product.id, product);
      if (data.length < PRODUCTS_PAGE_SIZE || productsMap.size >= total) break;
    }
    return productsMap;
  }

  @Cron(CronExpression.EVERY_HOUR)
  async processActivePolicies(): Promise<void> {
    await this.claims.purgeExpiredEvidence().catch((err) =>
      this.logger.warn(`Evidence retention purge failed: ${err instanceof Error ? err.message : String(err)}`),
    );
    const ttlMs = parseInt(
      this.configService?.get<string>('CLAIMS_WORKER_LOCK_TTL_MS') ?? '900000',
      10,
    );

    await this.lockService.runWithLock(
      'lock:job:claims-worker',
      ttlMs,
      async () => {
        await this.executeProcessActivePolicies();
      },
      { enableHeartbeat: true },
    );
  }

  private async executeProcessActivePolicies(): Promise<void> {
    const tickStart = Date.now();
    this.logger.log('Claims worker tick — scanning for expiring policies');

    // #486 — release policies stranded in PROCESSING before scanning, so any
    // reverted to ACTIVE are retried (or expired) by this same tick. Failure
    // here must not block the regular scan.
    try {
      const recovery = await this.claims.recoverStuckProcessingPolicies();
      if (recovery.scanned > 0) {
        this.logger.warn(
          `Stuck PROCESSING recovery — scanned: ${recovery.scanned}, revertedToActive: ${recovery.revertedToActive}, ` +
          `markedClaimed: ${recovery.markedClaimed}, needsManualReview: ${recovery.needsManualReview}, skipped: ${recovery.skipped}`,
        );
      }
    } catch (err) {
      this.logger.error('Stuck PROCESSING recovery failed', err);
    }

    const now        = new Date();
    const oneHourOut = new Date(now.getTime() + 60 * 60 * 1000);

    // #855 — read expiring policies in keyset pages ordered by id, instead of
    // loading every expiring policy at once. Resuming after the last id means a
    // policy that stays ACTIVE (see #854) is never read twice in one tick.
    let productsMap: Map<string, ProductSummary> | null = null;
    let productsLoadedAt = 0;
    let lastId: string | undefined;
    let totalPolicies  = 0;
    let totalSucceeded = 0;
    let totalFailed    = 0;
    let totalRpcErrors = 0;

    for (;;) {
      const expiringPage = await this.prisma.policy.findMany({
        where: {
          status:  'ACTIVE',
          endTime: { lte: oneHourOut },
          ...(lastId ? { id: { gt: lastId } } : {}),
        },
        select: { id: true, policyholder: true, endTime: true, status: true },
        orderBy: { id: 'asc' },
        take: EXPIRING_PAGE_SIZE,
      });

      if (expiringPage.length === 0) break;

      totalPolicies += expiringPage.length;

      // #266 — Fetch active products once per tick to avoid repeating N+1 Product queries inside batch loop
      if (!productsMap || Date.now() - productsLoadedAt > PRODUCTS_STALENESS_WINDOW_MS) {
        productsMap = await this.loadActiveProductsMap();
        productsLoadedAt = Date.now();
      }

      this.logger.log(
        `Found ${expiringPage.length} expiring policies — processing in batches of ${BATCH_SIZE}`,
      );

      const pageTotals = await this.processExpiringPage(expiringPage, productsMap);
      totalSucceeded += pageTotals.succeeded;
      totalFailed    += pageTotals.failed;
      totalRpcErrors += pageTotals.rpcErrors;

      lastId = expiringPage[expiringPage.length - 1].id;
      if (expiringPage.length < EXPIRING_PAGE_SIZE) break;

      // Jitter before the next page, same as between batches.
      await sleep(jitterMs(1_000, 5_000));
    }

    if (totalPolicies === 0) {
      this.logger.log('No expiring policies found');
      await this.recordHeartbeat();
      return;
    }

    const elapsedMs = Date.now() - tickStart;
    this.logger.log(
      `Claims worker tick complete — policies: ${totalPolicies}, ` +
      `succeeded: ${totalSucceeded}, failed: ${totalFailed}, ` +
      `rpcErrors: ${totalRpcErrors}, elapsedMs: ${elapsedMs}`,
    );
    await this.recordHeartbeat();
  }

  /**
   * Auto-process one page of expiring policies in batches of BATCH_SIZE.
   */
  private async processExpiringPage(
    expiringPolicies: Array<{ id: string; policyholder: string; endTime: Date; status: PolicyStatus }>,
    productsMap: Map<string, ProductSummary>,
  ): Promise<{ succeeded: number; failed: number; rpcErrors: number }> {
    let succeeded = 0;
    let failed    = 0;
    let rpcErrors = 0;

    for (let i = 0; i < expiringPolicies.length; i += BATCH_SIZE) {
      const batch      = expiringPolicies.slice(i, i + BATCH_SIZE);
      const batchIndex = Math.floor(i / BATCH_SIZE) + 1;
      const totalBatches = Math.ceil(expiringPolicies.length / BATCH_SIZE);

      this.logger.log(`Processing batch ${batchIndex}/${totalBatches} (${batch.length} policies)`);

      const batchResults = await Promise.allSettled(
        batch.map(async (policy) => {
          this.logger.log(
            `auto_process: policyId=${policy.id} holder=${policy.policyholder} endTime=${policy.endTime.toISOString()}`,
          );

          let result: string;
          try {
            result = await this.claims.autoProcess(policy.id, productsMap);
          } catch (err) {
            const isRpcError =
              err instanceof Error &&
              (err.message.includes('RPC') ||
                err.message.includes('soroban') ||
                err.message.includes('network') ||
                err.message.includes('timeout'));
            if (isRpcError) rpcErrors++;
            throw err;
          }

          // #854 — AlreadyProcessed and PolicyNotActive mean a claim already exists or the
          // policy is not in a state to be auto-processed. An ACTIVE policy in that state
          // may have an in-flight claim, so it must not be expired here.
          // #1081 — Failed means autoProcess hit a transient error (RPC blip, missing
          // product snapshot) and already reverted the policy to ACTIVE for retry; treat
          // it the same as the above so the worker doesn't immediately re-expire it.
          const keepStatus =
            result === CLAIM_RESULT.ALREADY_PROCESSED ||
            result === CLAIM_RESULT.POLICY_NOT_ACTIVE ||
            result === CLAIM_RESULT.FAILED;

          if (result !== CLAIM_RESULT.PAID && result !== CLAIM_RESULT.PENDING_FINAL_PERIOD && !keepStatus) {
            // #260/#367 — guard on the expected status (captured at query time,
            // above) so a concurrent status-writing path (a cancel endpoint,
            // admin override, overlapping cron ticks, or ClaimsService's own
            // PROCESSING gate) can't have this blindly overwrite whatever
            // status is actually there. If it changed since the query,
            // updateMany's WHERE matches nothing and count is 0 below.
            const { count } = await this.prisma.policy.updateMany({
              where: { id: policy.id, status: policy.status },
              data:  { status: transition(policy.status, 'EXPIRED') as PolicyStatus, version: { increment: 1 } },
            });
            if (count === 0) {
              this.logger.warn(
                `Policy ${policy.id} status guard missed on EXPIRED transition — status changed underneath the worker`,
              );
            } else {
              await this.claims.invalidatePolicyStateCache(policy.id);
            }
          }

          return { policyId: policy.id, result };
        }),
      );

      const batchSucceeded = batchResults.filter((r) => r.status === 'fulfilled').length;
      const batchFailed    = batchResults.filter((r) => r.status === 'rejected').length;
      succeeded += batchSucceeded;
      failed    += batchFailed;

      this.logger.log(
        `Batch ${batchIndex}/${totalBatches} complete — succeeded: ${batchSucceeded}, failed: ${batchFailed}`,
      );

      // Jitter between batches so we don't hammer the RPC node on the next one.
      if (i + BATCH_SIZE < expiringPolicies.length) {
        const delay = jitterMs(1_000, 5_000);
        this.logger.debug(`Jitter delay before next batch: ${delay}ms`);
        await sleep(delay);
      }
    }

    return { succeeded, failed, rpcErrors };
  }
}
