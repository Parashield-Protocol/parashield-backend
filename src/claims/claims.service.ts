import { Injectable, Logger, BadRequestException, ConflictException, NotFoundException, BadGatewayException, ForbiddenException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { nativeToScVal } from '@stellar/stellar-sdk';
import { StellarService } from '../stellar/stellar.service';
import { OracleService } from '../oracle/oracle.service';
import { PolicyService, ProductSummary, PolicySummary } from '../policy/policy.service';
import { PrismaService } from '../prisma/prisma.service';
import { transition } from '../policy/policy-status.machine';
import { Prisma, ClaimStatus, PolicyStatus } from '@prisma/client';
import { WebhooksService } from '../common/events/webhooks.service';
import { StatusEventsService } from '../common/events/status-events.service';
import { ErrorCode } from '../common/errors/error-codes';
import { compareScaledToThreshold, parseDecimalScaled, parseFixedPointBigInt } from '../common/utils/decimal';
import { financialBatch, financialTransaction, isSerializationFailure } from '../prisma/financial-transaction';
import { PolicyStateCacheService, DerivedPolicyState } from './policy-state-cache.service';
import { readClaimEvaluationSnapshot } from './claim-evaluation-snapshot';
import {
  MAX_EVIDENCE_FILE_SIZE,
  MAX_EVIDENCE_FILES,
  MAX_EVIDENCE_PER_CLAIM_SIZE,
  MAX_EVIDENCE_UPLOAD_SIZE,
  validateEvidenceFile,
} from './evidence-validation';

// 'Rejected' = trigger evaluated and not met (claim REJECTED). 'Failed' = an error
// path that marked the claim FAILED for manual review (#807).
// #1074 — exported as a const map (not just a union type) so callers like
// ClaimsWorker can reference CLAIM_RESULT.PAID instead of a string literal,
// which a typo-checked union type does not protect against.
export const CLAIM_RESULT = {
  PAID: 'Paid',
  REJECTED: 'Rejected',
  FAILED: 'Failed',
  EXPIRED: 'Expired',
  ALREADY_CLAIMED: 'AlreadyClaimed',
  ALREADY_PROCESSED: 'AlreadyProcessed',
  POLICY_NOT_ACTIVE: 'PolicyNotActive',
  PENDING_FINAL_PERIOD: 'PendingFinalPeriod',
} as const;

export type ClaimResult = (typeof CLAIM_RESULT)[keyof typeof CLAIM_RESULT];

export interface ClaimSummary {
  id:             string;
  policyId:       string;
  claimant:       string;
  coverageAmount: string;
  payoutAmount:   string | null;
  triggerMet:     boolean;
  status:         string;
  submittedAt:    number;
  processedAt:    number | null;
  // #344 — both columns exist on the Claim model but were dropped when
  // mapping to this summary shape, so the API response silently lost them.
  txHash:         string | null;
  createdAt:      number;
}

/** Outcome counts from a single stuck-PROCESSING recovery sweep (#486). */
export interface StuckPolicyRecoverySummary {
  scanned:           number;
  revertedToActive:  number;
  markedClaimed:     number;
  // PROCESSING claim with a txHash: on-chain outcome unknown, not retried.
  needsManualReview: number;
  skipped:           number;
}

// #486 — how long a policy may sit in PROCESSING before the worker treats
// the claim flow as dead. autoProcess holds the gate for seconds (oracle read
// + one Soroban call), so this is far outside any legitimate in-flight window.
const DEFAULT_STUCK_PROCESSING_MINUTES = 30;
/** Stuck policies recovered concurrently per chunk (#822). */
const STUCK_RECOVERY_CONCURRENCY = 5;
// Report each unconfirmed-txHash policy at most once per day so hourly recovery
// sweeps do not re-alert the same policy every tick.
const MANUAL_REVIEW_REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;

// #589 — per-wallet claim totals are cached briefly so paginated history
// requests don't run a COUNT on every page. Entries are dropped whenever a
// claim is created for the wallet, so the total never lags a new claim.
// Instance-local only: this Map lives in process memory. Multi-instance deploys
// each keep their own cache and invalidation on one pod does not clear others,
// so a COUNT can still run on another instance. Documented single-instance
// assumption — move to Redis with the same TTL if horizontal scaling is needed.
const CLAIM_COUNT_CACHE_TTL_MS = 30_000;
const CLAIM_COUNT_CACHE_MAX_ENTRIES = 1000;

// #603 — minimum spacing between Soroban contract invocations from this
// instance, so a burst of claims can't flood the RPC endpoint.
const CONTRACT_CALL_MIN_INTERVAL_MS = 100;

// #603 — policy ids are UUIDs (Prisma @default(uuid())).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ClaimsService — submits and queries claims on the Claims Processor contract.
 *
 * The primary flow is `autoProcess` — triggered by the ClaimsWorker on a schedule.
 * No manual claim filing required for parametric insurance.
 */
@Injectable()
export class ClaimsService {
  private static readonly EVIDENCE_RETENTION_DAYS = 90;
  private readonly logger = new Logger(ClaimsService.name);
  private readonly claimCountCache = new Map<string, { total: number; expiresAt: number }>();
  private readonly manualReviewReportedAt = new Map<string, number>();
  private nextContractCallAt = 0;

  /** Cache key for claim counts. Normalising means every caller hits the same entry for a wallet (#850). */
  private claimCountKey(wallet: string): string {
    return wallet.trim().toUpperCase();
  }

  constructor(
    private readonly stellar: StellarService,
    private readonly oracleService: OracleService,
    private readonly policyService: PolicyService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly statusEvents: StatusEventsService,
    private readonly webhooks: WebhooksService,
    @Optional()
    private readonly policyStateCache?: PolicyStateCacheService,
  ) {}

  // #583 — reserves the next call slot synchronously, then waits for it, so
  // concurrent callers are spaced CONTRACT_CALL_MIN_INTERVAL_MS apart.
  private async waitForContractCallSlot(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextContractCallAt);
    this.nextContractCallAt = slot + CONTRACT_CALL_MIN_INTERVAL_MS;
    if (slot > now) {
      await new Promise<void>((resolve) => setTimeout(resolve, slot - now));
    }
  }

  async uploadEvidence(
    claimId: string,
    claimant: string,
    files: Array<{ originalname: string; mimetype: string; buffer: Buffer }>,
  ): Promise<Array<{ filename: string; mimeType: string; size: number }>> {
    if (!files?.length) {
      throw new BadRequestException('At least one evidence file is required');
    }
    if (files.length > MAX_EVIDENCE_FILES) {
      throw new BadRequestException(`A maximum of ${MAX_EVIDENCE_FILES} evidence files may be uploaded`);
    }
    // #813 — enforce size limits in the service as well as in the controller's
    // multer config, so no other caller can write unbounded blobs to the DB.
    for (const file of files) {
      if (file.buffer.length > MAX_EVIDENCE_FILE_SIZE) {
        throw new BadRequestException(
          `Evidence file exceeds ${MAX_EVIDENCE_FILE_SIZE / (1024 * 1024)}MB limit.`,
        );
      }
    }
    const uploadBytes = files.reduce((sum, file) => sum + file.buffer.length, 0);
    if (uploadBytes > MAX_EVIDENCE_UPLOAD_SIZE) {
      throw new BadRequestException(
        `Evidence upload exceeds ${MAX_EVIDENCE_UPLOAD_SIZE / (1024 * 1024)}MB in total.`,
      );
    }

    const claim = await this.prisma.claim.findUnique({
      where: { id: claimId },
      select: { id: true, claimant: true },
    });
    if (!claim) {
      throw new NotFoundException('Claim not found');
    }
    if (claim.claimant !== claimant) {
      throw new ForbiddenException('Claim belongs to a different wallet');
    }

    const evidence = files.map((file) => {
      const validation = validateEvidenceFile(file.mimetype, file.buffer);
      if (!validation.valid) {
        throw new BadRequestException(validation.error);
      }
      return {
        claimId,
        filename: file.originalname,
        mimeType: file.mimetype,
        size: file.buffer.length,
        content: Buffer.from(file.buffer) as Buffer<ArrayBuffer>,
      };
    });

    // #813 — cap the evidence stored per claim, counting earlier uploads, so
    // repeated uploads can't grow one claim's rows without bound. The aggregate
    // check and createMany run in one SERIALIZABLE transaction so concurrent
    // uploads cannot both pass the cap and overshoot it.
    return financialTransaction(this.prisma, `uploadEvidence(${claimId})`, async (tx) => {
      const stored = await tx.claimEvidence.aggregate({
        where: { claimId },
        _sum: { size: true },
      });
      const storedBytes = stored._sum.size ?? 0;
      if (storedBytes + uploadBytes > MAX_EVIDENCE_PER_CLAIM_SIZE) {
        throw new BadRequestException(
          `Evidence for a claim may not exceed ${MAX_EVIDENCE_PER_CLAIM_SIZE / (1024 * 1024)}MB in total.`,
        );
      }

      await tx.claimEvidence.createMany({ data: evidence });
      return evidence.map(({ filename, mimeType, size }) => ({ filename, mimeType, size }));
    });
  }

  /** Remove binary evidence older than the configured retention window. */
  async purgeExpiredEvidence(now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - ClaimsService.EVIDENCE_RETENTION_DAYS * 86400000);
    const result = await this.prisma.claimEvidence.deleteMany({ where: { createdAt: { lt: cutoff } } });
    return result.count;
  }

  // #350 — builds an auditLog.create() operation to append to a
  // $transaction([...]) array alongside the status-changing write itself,
  // so the two commit together and the audit trail can't fall out of sync
  // with the actual status history.
  private auditOp(entityType: 'Policy' | 'Claim', entityId: string, fromStatus: string, toStatus: string, reason?: string, actor = 'system') {
    return this.prisma.auditLog.create({
      data: { entityType, entityId, fromStatus, toStatus, reason, actor },
    });
  }

  /** Trigger automatic claim evaluation for a policy. */
  async autoProcess(policyId: string, productsMap?: Map<string, ProductSummary>): Promise<ClaimResult> {
    this.logger.log(`auto_process policy: ${policyId}`);

    // Policy and oracle input must come from the same database snapshot. At
    // REPEATABLE READ, a concurrent update cannot produce a mixed decision.
    const { policy, reading } = await readClaimEvaluationSnapshot(this.prisma, policyId);
    if (!policy) {
      this.logger.warn(`Policy ${policyId} not found in DB`);
      return CLAIM_RESULT.POLICY_NOT_ACTIVE;
    }

    if (policy.status !== PolicyStatus.ACTIVE) {
      this.logger.warn(`Policy ${policyId} is not ACTIVE (status: ${policy.status})`);
      return CLAIM_RESULT.POLICY_NOT_ACTIVE;
    }

    // Expired check — policy.endTime is the authoritative reference, not the
    // lazily-updated status column (the EXPIRED cron runs at best once an hour).
    if (new Date() > policy.endTime) {
      this.logger.warn(`Policy ${policyId} coverage period ended at ${policy.endTime.toISOString()}`);
      return CLAIM_RESULT.EXPIRED;
    }

    // #258 — evaluate only after endTime. Oracle keys that aggregate a whole
    // period (e.g. a rainfall month) may not be fully ingested until that
    // period has actually elapsed. Evaluating the trigger against a partial
    // reading and terminally REJECTING would be silent and irreversible. Skip
    // without touching any state until endTime has actually passed — the next
    // hourly tick will pick this policy back up (it's still ACTIVE with the
    // same endTime) once the full period's data is available.
    if (new Date() < policy.endTime) {
      this.logger.log(
        `Policy ${policyId} endTime (${policy.endTime.toISOString()}) not yet reached — deferring trigger evaluation`,
      );
      return CLAIM_RESULT.PENDING_FINAL_PERIOD;
    }

    // Duplicate guard (#163), atomic policy gate (#164) and claim insert run as
    // one SERIALIZABLE transaction so a concurrent autoProcess/submitClaim on
    // the same policy can't pass the duplicate check in between. The gate is
    // also guarded on the version read above (optimistic lock), so the policy
    // snapshot validated above is exactly the one that gets gated.
    const reservation = await financialTransaction(this.prisma, `autoProcess(${policyId})`, async (tx) => {
      const existingClaim = await tx.claim.findFirst({
        where: {
          policyId,
          status: { in: [ClaimStatus.PROCESSING, ClaimStatus.PAID, ClaimStatus.REJECTED] },
        },
      });
      if (existingClaim) return { kind: 'duplicate' as const, existingClaim };

      // Conditional updateMany: exactly one caller flips ACTIVE → PROCESSING;
      // the other sees count=0 and bails before any oracle read or contract call.
      const gateResult = await tx.policy.updateMany({
        where: { id: policyId, status: PolicyStatus.ACTIVE, version: policy.version },
        data:  { status: PolicyStatus.PROCESSING, version: { increment: 1 } },
      });
      if (gateResult.count === 0) return { kind: 'lostRace' as const };

      const claim = await tx.claim.create({
        data: {
          policyId,
          claimant:       policy.policyholder,
          coverageAmount: policy.coverageXlm,
          triggerMet:     false,
          status:         ClaimStatus.PROCESSING,
        },
      });
      return { kind: 'reserved' as const, claim };
    });

    if (reservation.kind === 'duplicate') {
      this.logger.warn(
        `Duplicate autoProcess call for policy ${policyId} — existing claim id=${reservation.existingClaim.id} status=${reservation.existingClaim.status}`,
      );
      return CLAIM_RESULT.ALREADY_PROCESSED;
    }
    if (reservation.kind === 'lostRace') {
      this.logger.warn(
        `Policy ${policyId} status gate missed — already claimed by a concurrent call`,
      );
      return CLAIM_RESULT.ALREADY_PROCESSED;
    }
    const { claim } = reservation;
    // Every later policy write in this flow is guarded on this version, so it
    // misses if the policy was reverted and re-gated by another attempt.
    const gatedPolicy = { id: policyId, status: PolicyStatus.PROCESSING, version: policy.version + 1 };
    // #350 — best-effort audit write after the guarded update succeeds; not
    // folded into the update itself so the gate can't be blocked by an
    // audit-log write failure.
    await this.auditOp('Policy', policyId, PolicyStatus.ACTIVE, PolicyStatus.PROCESSING, 'autoProcess claim evaluation started')
      .catch((err) => this.logger.error(`Failed to write audit log for policy ${policyId} PROCESSING gate`, err));
    this.statusEvents.emitPolicyStatusChange(policyId, PolicyStatus.PROCESSING);
    await this.policyStateCache?.invalidate(policyId);

    this.logger.log(`Processing claim for policy: id=${policy.id} holder=${policy.policyholder.slice(0, 8)}...${policy.policyholder.slice(-4)} coverage=${policy.coverageXlm}`);

    this.claimCountCache.delete(this.claimCountKey(policy.policyholder));
    this.logger.log(`Claim record created: id=${claim.id} policyId=${policyId}`);

    // Use the oracle row captured with the policy above; do not issue a second,
    // independently committed read here.
    if (!reading) {
      this.logger.warn(`No oracle reading for key=${policy.oracleKey} — rejecting claim ${claim.id}`);
      await financialBatch(this.prisma, `claim ${claim.id}`, () => [
        this.prisma.claim.update({
          where: { id: claim.id },
          data:  { status: ClaimStatus.REJECTED, processedAt: new Date() },
        }),
        this.auditOp('Claim', claim.id, ClaimStatus.PROCESSING, ClaimStatus.REJECTED, 'No oracle reading available'),
      ]);
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.REJECTED,
        timestamp: Date.now(),
        actorId: 'system',
        reason: 'No oracle reading available',
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.REJECTED,
        actorId: 'system',
        timestamp: Date.now(),
        reason: 'No oracle reading available',
      });
      await this.policyStateCache?.invalidate(policyId);
      return CLAIM_RESULT.REJECTED;
    }

    // Evaluate trigger condition against product definition (#120: direct lookup, #266: cached map lookup).
    // #492 — when the worker supplies productsMap (every ACTIVE product, loaded
    // once per tick) it is authoritative: getProductById applies the same
    // ACTIVE filter, so a miss here would just be one wasted query per policy
    // that can only return null. Only callers without a map hit the DB.
    const product = productsMap
      ? (productsMap.get(policy.productId) ?? null)
      : await this.policyService.getProductById(policy.productId);
    if (!product) {
      // #259 — the product may have been deactivated after this policy was
      // sold. Silently substituting a hardcoded threshold/comparison here
      // would evaluate the claim against rules that don't match what the
      // policyholder actually bought. Fail loud and revert the atomic gate
      // so this is caught for manual review instead of silently mis-scored.
      this.logger.error(
        `Product ${policy.productId} not found for policy ${policyId} — cannot evaluate trigger, marking claim FAILED for manual review`,
      );
      await financialBatch(this.prisma, `claim ${claim.id}`, () => [
        this.prisma.claim.update({
          where: { id: claim.id },
          data:  { status: ClaimStatus.FAILED, processedAt: new Date() },
        }),
        this.prisma.policy.updateMany({
          where: gatedPolicy,
          data:  { status: PolicyStatus.ACTIVE, version: { increment: 1 } },
        }),
        this.auditOp('Claim', claim.id, ClaimStatus.PROCESSING, ClaimStatus.FAILED, 'Product not found'),
        this.auditOp('Policy', policyId, PolicyStatus.PROCESSING, PolicyStatus.ACTIVE, 'Reverted: product not found'),
      ]);
      this.statusEvents.emitPolicyStatusChange(policyId, PolicyStatus.ACTIVE);
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.FAILED,
        timestamp: Date.now(),
        actorId: 'system',
        reason: 'Product not found',
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.FAILED,
        actorId: 'system',
        timestamp: Date.now(),
        reason: 'Product not found',
      });
      await this.policyStateCache?.invalidate(policyId);
      return CLAIM_RESULT.FAILED;
    }
    // #245 — Guard against non-numeric threshold values. Product.threshold is a
    // free-text string at the service boundary (Decimal serialised via .toString()).
    // #712 — Parse it exactly (scaled BigInt) instead of `parseFloat`, which loses
    // precision and could put a boundary value on the wrong side of the trigger.
    // An unparseable threshold is treated the same as a missing product: fail loud
    // for manual review and revert the atomic gate so the policy can be retried.
    let threshold: bigint;
    try {
      // #1051 — prefer the trigger snapshot taken when the policy was sold; fall back to
      // the live product only for policies created before snapshots existed.
      threshold = parseDecimalScaled(policy.triggerThreshold?.toString() ?? product.threshold);
    } catch {
      this.logger.error(
        `Product ${policy.productId} has non-numeric threshold "${product.threshold}" — cannot evaluate trigger for policy ${policyId}, marking claim FAILED for manual review`,
      );
      await financialBatch(this.prisma, `claim ${claim.id}`, () => [
        this.prisma.claim.update({
          where: { id: claim.id },
          data:  { status: ClaimStatus.FAILED, processedAt: new Date() },
        }),
        this.prisma.policy.updateMany({
          where: gatedPolicy,
          data:  { status: PolicyStatus.ACTIVE, version: { increment: 1 } },
        }),
        this.auditOp('Claim', claim.id, ClaimStatus.PROCESSING, ClaimStatus.FAILED, 'Non-numeric product threshold'),
        this.auditOp('Policy', policyId, PolicyStatus.PROCESSING, PolicyStatus.ACTIVE, 'Reverted: non-numeric product threshold'),
      ]);
      this.statusEvents.emitPolicyStatusChange(policyId, PolicyStatus.ACTIVE);
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.FAILED,
        timestamp: Date.now(),
        actorId: 'system',
        reason: 'Non-numeric product threshold',
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.FAILED,
        actorId: 'system',
        timestamp: Date.now(),
        reason: 'Non-numeric product threshold',
      });
      await this.policyStateCache?.invalidate(policyId);
      return CLAIM_RESULT.FAILED;
    }
    const comparison = policy.triggerComparison ?? product.comparison;

    // #712 — Compare the exact scaled values. Semantics are unchanged: 'LessThan'
    // triggers strictly below the threshold, otherwise strictly above; a reading
    // exactly equal to the threshold never triggers.
    const readingValue = parseFixedPointBigInt(reading.value);
    const triggerMet = compareScaledToThreshold(readingValue, threshold, comparison);

    this.logger.log(
      `Trigger eval: key=${reading.key} value=${reading.value} threshold=${threshold} triggerMet=${triggerMet}`,
    );

    if (!triggerMet) {
      await financialBatch(this.prisma, `claim ${claim.id}`, () => [
        this.prisma.claim.update({
          where: { id: claim.id },
          data:  { status: ClaimStatus.REJECTED, triggerMet: false, processedAt: new Date() },
        }),
        this.auditOp('Claim', claim.id, ClaimStatus.PROCESSING, ClaimStatus.REJECTED, 'Trigger condition not met'),
      ]);
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.REJECTED,
        timestamp: Date.now(),
        actorId: 'system',
        reason: 'Trigger condition not met',
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.REJECTED,
        actorId: 'system',
        timestamp: Date.now(),
        reason: 'Trigger condition not met',
      });
      await this.policyStateCache?.invalidate(policyId);
      return CLAIM_RESULT.REJECTED;
    }

    // Trigger met — initiate Soroban payout via Claims Processor contract
    const contractId = this.config.get<string>('CLAIMS_PROCESSOR_CONTRACT') ?? '';
    if (!contractId || !/^C[A-Z2-7]{55}$/.test(contractId)) {
      throw new BadGatewayException(
        'CLAIMS_PROCESSOR_CONTRACT not configured or invalid format. Expected a Stellar contract ID (C...).',
      );
    }

    let txHash: string;
    try {
      await this.waitForContractCallSlot();
      txHash = await this.stellar.invokeContract(
        contractId,
        'process_claim',
        [nativeToScVal(policyId, { type: 'string' })],
      );
      // #593 — never trust the contract-invocation result: a Stellar transaction
      // hash is exactly 64 hex characters. Anything else is treated as a failed
      // payout so it is never persisted as a PAID txHash.
      if (typeof txHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txHash)) {
        throw new Error('Unexpected Soroban response: invalid transaction hash');
      }
      this.logger.log(`Soroban payout initiated: txHash=${txHash} claimId=${claim.id}`);
    } catch (err) {
      // #165 — payout failure: mark claim FAILED and revert the atomic policy gate so
      // the policy can be retried on the next worker tick rather than being stuck.
      this.logger.error(`Soroban payout failed for claim ${claim.id}`, err);
      await financialBatch(this.prisma, `claim ${claim.id}`, () => [
        this.prisma.claim.update({
          where: { id: claim.id },
          data:  { status: ClaimStatus.FAILED, processedAt: new Date() },
        }),
        this.prisma.policy.updateMany({
          where: gatedPolicy,
          data:  { status: PolicyStatus.ACTIVE, version: { increment: 1 } },
        }),
        this.auditOp('Claim', claim.id, ClaimStatus.PROCESSING, ClaimStatus.FAILED, 'On-chain payout failed'),
        this.auditOp('Policy', policyId, PolicyStatus.PROCESSING, PolicyStatus.ACTIVE, 'Reverted: on-chain payout failed'),
      ]);
      this.statusEvents.emitPolicyStatusChange(policyId, PolicyStatus.ACTIVE);
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.FAILED,
        timestamp: Date.now(),
        actorId: 'system',
        reason: 'On-chain payout failed',
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.FAILED,
        actorId: 'system',
        timestamp: Date.now(),
        reason: 'On-chain payout failed',
      });
      await this.policyStateCache?.invalidate(policyId);
      return CLAIM_RESULT.FAILED;
    }

    // #166 — Wrap both DB writes in a single transaction so a crash between them can't
    // leave claim=PROCESSING / policy=PROCESSING while txHash is already on-chain.
    // On retry the duplicate-guard or atomic gate above catches the already-PROCESSING
    // claim/policy and returns AlreadyProcessed instead of re-invoking the contract.
    //
    // #260 — the policy write is guarded with an expected-status WHERE (rather than
    // `where: { id }` alone) so a second status-writing path racing on this row can't
    // silently clobber it; the affected-row count is checked below.
    let policyUpdateResult: { count: number } = { count: 0 };
    let persisted = false;
    let persistenceError: unknown;
    for (let attempt = 1; attempt <= 3 && !persisted; attempt += 1) {
      try {
        [, policyUpdateResult] = await financialBatch(this.prisma, `claim ${claim.id}`, () => [
          this.prisma.claim.update({ where: { id: claim.id }, data: { status: ClaimStatus.PAID, triggerMet: true, processedAt: new Date(), txHash, payoutAmount: policy.coverageXlm } }),
          this.prisma.policy.updateMany({ where: gatedPolicy, data: { status: transition('PROCESSING', 'CLAIMED') as PolicyStatus, version: { increment: 1 } } }),
          this.auditOp('Claim', claim.id, ClaimStatus.PROCESSING, ClaimStatus.PAID, `Payout confirmed, txHash=${txHash}`),
        ]);
        persisted = true;
      } catch (error) {
        persistenceError = error;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 100));
      }
    }
    if (!persisted) {
      this.logger.error(`On-chain payout succeeded but DB reconciliation failed for claim ${claim.id}`, persistenceError);
      throw persistenceError;
    }

    if (policyUpdateResult.count === 0) {
      this.logger.error(
        `Policy ${policyId} status guard missed on CLAIMED transition — status changed underneath a paid claim (claim ${claim.id}, txHash ${txHash})`,
      );
    } else {
      // Logged outside the transaction above since whether the policy guard
      // succeeded is only known from its result, and the array $transaction
      // form runs every statement unconditionally -- an audit row here can't
      // be made conditional on `count` without an interactive transaction,
      // which would mean re-running the payout-confirming claim write inside
      // a second transaction. A best-effort log call after the fact is an
      // acceptable tradeoff for this rare guard-miss path.
      await this.prisma.auditLog.create({
        data: { entityType: 'Policy', entityId: policyId, fromStatus: PolicyStatus.PROCESSING, toStatus: PolicyStatus.CLAIMED, reason: `Payout confirmed, txHash=${txHash}` },
      }).catch((err) => this.logger.error(`Failed to write audit log for policy ${policyId} CLAIMED transition`, err));
      this.statusEvents.emitPolicyStatusChange(policyId, PolicyStatus.CLAIMED);
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.PAID,
        timestamp: Date.now(),
        actorId: 'system',
        reason: `Payout confirmed, txHash=${txHash}`,
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PROCESSING,
        toStatus: ClaimStatus.PAID,
        actorId: 'system',
        timestamp: Date.now(),
        reason: `Payout confirmed, txHash=${txHash}`,
      });
      await this.policyStateCache?.invalidate(policyId);
    }

    return CLAIM_RESULT.PAID;
  }

  /**
   * #486 — recover policies stranded in PROCESSING.
   *
   * autoProcess flips a policy ACTIVE → PROCESSING before evaluating it, and
   * relies on later writes to move it on. If the process crashes, the DB
   * write fails, or the payout-failure rollback itself fails, nothing ever
   * touches the row again: the worker only scans ACTIVE policies. The
   * trigger-not-met / no-reading paths also leave the policy in PROCESSING,
   * which the worker's guarded ACTIVE → EXPIRED update then misses.
   *
   * Any policy whose PROCESSING status is older than
   * CLAIMS_STUCK_PROCESSING_MINUTES (default 30) is resolved from its claims:
   *  - a PAID claim exists           → CLAIMED (payout already recorded)
   *  - a PROCESSING claim has a txHash → left as-is and logged (something
   *    was submitted on-chain but its outcome is unknown; retrying could
   *    double-pay, so it needs manual review)
   *  - otherwise                     → ACTIVE, with any PROCESSING claims
   *    marked FAILED, so the next worker scan re-evaluates it (retry) or
   *    expires it exactly like any other ACTIVE policy.
   *
   * Every write is guarded on status = PROCESSING and the same updatedAt
   * cutoff, so a policy that makes progress concurrently is left alone.
   */
  async recoverStuckProcessingPolicies(now: Date = new Date()): Promise<StuckPolicyRecoverySummary> {
    const configured = parseInt(this.config.get<string>('CLAIMS_STUCK_PROCESSING_MINUTES') ?? '', 10);
    const stuckMinutes = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_STUCK_PROCESSING_MINUTES;
    const cutoff = new Date(now.getTime() - stuckMinutes * 60 * 1000);

    const stuck = await this.prisma.policy.findMany({
      where:  { status: PolicyStatus.PROCESSING, updatedAt: { lt: cutoff } },
      select: { id: true, claims: { select: { id: true, status: true, txHash: true } } },
    });

    const summary: StuckPolicyRecoverySummary = {
      scanned: stuck.length, revertedToActive: 0, markedClaimed: 0, needsManualReview: 0, skipped: 0,
    };
    if (stuck.length === 0) return summary;

    this.logger.warn(`Found ${stuck.length} policies stuck in PROCESSING for more than ${stuckMinutes} minutes — recovering`);

    // Recover in parallel chunks rather than one policy at a time (#822). A
    // sequential loop costs a round trip per policy, so a large backlog can
    // take long enough for more policies to get stuck. Each policy has its own
    // guarded update, so the policies in a chunk do not interfere.
    const recoverOne = async (policy: (typeof stuck)[number]): Promise<void> => {
        const guard = { id: policy.id, status: PolicyStatus.PROCESSING, updatedAt: { lt: cutoff } };
        const paidClaim = policy.claims.find((c) => c.status === ClaimStatus.PAID);
        const inFlightClaims = policy.claims.filter((c) => c.status === ClaimStatus.PROCESSING);
        const unconfirmedOnChain = inFlightClaims.find((c) => c.txHash);

        try {
          if (paidClaim) {
            const { count } = await this.prisma.policy.updateMany({
              where: guard,
              data:  { status: transition(PolicyStatus.PROCESSING, PolicyStatus.CLAIMED) as PolicyStatus, version: { increment: 1 } },
            });
            if (count === 0) { summary.skipped++; return; }
            await this.auditOp('Policy', policy.id, PolicyStatus.PROCESSING, PolicyStatus.CLAIMED, `Recovered stuck PROCESSING: claim ${paidClaim.id} already PAID`)
              .catch((err) => this.logger.error(`Failed to write audit log for policy ${policy.id} recovery`, err));
            this.statusEvents.emitPolicyStatusChange(policy.id, PolicyStatus.CLAIMED);
            this.webhooks.notifyPolicyStatusChange({
              policyId: policy.id,
              fromStatus: PolicyStatus.PROCESSING,
              toStatus: PolicyStatus.CLAIMED,
              timestamp: Date.now(),
            });
            await this.policyStateCache?.invalidate(policy.id);
            summary.markedClaimed++;
            this.logger.warn(`Recovered stuck policy ${policy.id} → CLAIMED (claim ${paidClaim.id} already PAID)`);
            return;
          }

          if (unconfirmedOnChain) {
            // Left in PROCESSING on purpose: the PolicyStatus enum has no ERROR
            // state to park it in, and reverting to ACTIVE would let the next
            // scan re-invoke the contract. Alert at most once per day per policy.
            summary.needsManualReview++;
            const lastReportedAt = this.manualReviewReportedAt.get(policy.id) ?? 0;
            if (now.getTime() - lastReportedAt >= MANUAL_REVIEW_REPORT_INTERVAL_MS) {
              this.manualReviewReportedAt.set(policy.id, now.getTime());
              this.logger.error(
                `Stuck policy ${policy.id} has claim ${unconfirmedOnChain.id} with unconfirmed txHash=${unconfirmedOnChain.txHash} — not retrying, manual review required`,
              );
            }
            return;
          }

          const reverted = await financialTransaction(this.prisma, `recoverStuckProcessing(${policy.id})`, async (tx) => {
            const { count } = await tx.policy.updateMany({
              where: guard,
              data:  { status: transition(PolicyStatus.PROCESSING, PolicyStatus.ACTIVE) as PolicyStatus, version: { increment: 1 } },
            });
            if (count === 0) return false;
            if (inFlightClaims.length > 0) {
              await tx.claim.updateMany({
                where: { id: { in: inFlightClaims.map((c) => c.id) }, status: ClaimStatus.PROCESSING },
                data:  { status: ClaimStatus.FAILED, processedAt: now },
              });
            }
            await tx.auditLog.createMany({
              data: [
                ...inFlightClaims.map((c) => ({
                  entityType: 'Claim', entityId: c.id,
                  fromStatus: ClaimStatus.PROCESSING, toStatus: ClaimStatus.FAILED,
                  reason: 'Recovered stuck PROCESSING: claim flow did not complete',
                })),
                {
                  entityType: 'Policy', entityId: policy.id,
                  fromStatus: PolicyStatus.PROCESSING, toStatus: PolicyStatus.ACTIVE,
                  reason: `Recovered stuck PROCESSING after ${stuckMinutes} minutes`,
                },
              ],
            });
            return true;
          });
          if (!reverted) { summary.skipped++; return; }

          this.statusEvents.emitPolicyStatusChange(policy.id, PolicyStatus.ACTIVE);
          await this.policyStateCache?.invalidate(policy.id);
          for (const c of inFlightClaims) {
            const reason = `Recovered stuck PROCESSING after ${stuckMinutes} minutes`;
            this.webhooks.notifyClaimStatusChange({
              claimId: c.id,
              fromStatus: ClaimStatus.PROCESSING,
              toStatus: ClaimStatus.FAILED,
              timestamp: Date.now(),
              actorId: 'system',
              reason,
            });
            this.statusEvents?.emitClaimStatusChange?.({
              claimId: c.id,
              fromStatus: ClaimStatus.PROCESSING,
              toStatus: ClaimStatus.FAILED,
              actorId: 'system',
              timestamp: Date.now(),
              reason,
            });
          }
          summary.revertedToActive++;
          this.logger.warn(`Recovered stuck policy ${policy.id} → ACTIVE (${inFlightClaims.length} in-flight claims marked FAILED)`);
        } catch (err) {
          // One bad row must not block recovery of the rest; it stays
          // PROCESSING and is retried on the next sweep.
          summary.skipped++;
          this.logger.error(`Failed to recover stuck policy ${policy.id}`, err);
        }
    };

    for (let i = 0; i < stuck.length; i += STUCK_RECOVERY_CONCURRENCY) {
      const chunk = stuck.slice(i, i + STUCK_RECOVERY_CONCURRENCY);
      await Promise.allSettled(chunk.map((policy) => recoverOne(policy)));
    }

    return summary;
  }

  /** Manually submit a claim for a policy (initiated by policyholder). */
  async submitClaim(claimant: string, policyId: string): Promise<string> {
    claimant = this.stellar.validateAccountAddress(claimant, 'claimant');
    this.logger.log(`submit_claim: policy=${policyId} claimant=${claimant.slice(0, 4)}...${claimant.slice(-4)}`);

    // Policy ids are UUIDs — reject any other format before hitting the DB.
    if (!UUID_PATTERN.test(policyId)) {
      throw new BadRequestException('policyId must be a valid UUID');
    }

    // #371 — Resolve policy and validate ownership FIRST, before any status
    // or duplicate-claim probes. Running the duplicate guard with only a
    // policyId before ownership checks would let an authenticated stranger
    // enumerate whether any active/processing claim exists on someone else's
    // policy by watching for ConflictException vs ForbiddenException.
    const policy = await this.prisma.policy.findUnique({ where: { id: policyId } });
    if (!policy) {
      throw new NotFoundException({ message: `Policy ${policyId} not found`, errorCode: ErrorCode.CLAIM_POLICY_NOT_FOUND });
    }
    // #177 — the JWT-authenticated wallet must own the policy being claimed
    // against; otherwise any authenticated wallet could file a claim on
    // someone else's policy.
    if (policy.policyholder !== claimant) {
      throw new ForbiddenException({ message: `Wallet ${claimant} does not own policy ${policyId}`, errorCode: ErrorCode.CLAIM_POLICY_NOT_OWNED });
    }
    if (policy.status !== PolicyStatus.ACTIVE) {
      throw new ConflictException({ message: `Policy ${policyId} is not active`, errorCode: ErrorCode.CLAIM_POLICY_NOT_ACTIVE });
    }

    // Expired check — policy.endTime is the authoritative reference, not the
    // lazily-updated status column (the EXPIRED cron runs at best once an hour).
    if (new Date() > policy.endTime) {
      throw new ConflictException({
        message: `Policy ${policyId} coverage period ended at ${policy.endTime.toISOString()}`,
        errorCode: ErrorCode.CLAIM_POLICY_EXPIRED,
      });
    }

    // #698 - validate the policy coverage against the product limit before creating
    // or submitting a claim. Policies created before this guard (or changed by
    // direct database access) must not result in an over-limit payout.
    const product = await this.policyService.getProductById(policy.productId);
    if (!product) {
      throw new NotFoundException('Product ' + policy.productId + ' not found for policy ' + policyId);
    }
    const coverageLimit = new Prisma.Decimal(product.coverageMax);
    if (policy.coverageXlm.gt(coverageLimit)) {
      throw new BadRequestException(
        'Claim amount ' + policy.coverageXlm.toString() + ' exceeds the policy coverage limit of ' + coverageLimit.toString(),
      );
    }

    // #808 — the duplicate-claim guard lives only inside the SERIALIZABLE
    // transaction below. A second, non-transactional copy here was redundant
    // (it could not prevent the race the transaction exists for) and cost an
    // extra query on every submission.
    const contractId = this.config.get<string>('CLAIMS_PROCESSOR_CONTRACT') ?? '';
    if (!contractId || !/^C[A-Z2-7]{55}$/.test(contractId)) {
      throw new BadGatewayException(
        'CLAIMS_PROCESSOR_CONTRACT not configured or invalid format. Expected a Stellar contract ID (C...).',
      );
    }

    // The policy re-check, duplicate claim guard and insert run as one
    // SERIALIZABLE transaction, so two concurrent submissions (or a submission
    // racing autoProcess) can't both pass the guard before either inserts.
    let claim: Awaited<ReturnType<typeof this.prisma.claim.create>>;
    try {
      claim = await financialTransaction(this.prisma, `submitClaim(${policyId})`, async (tx) => {
        // Optimistic lock: the checks above ran against `policy`; refuse to
        // file against it if any status write has landed since.
        const current = await tx.policy.findUnique({ where: { id: policyId } });
        if (!current || current.status !== PolicyStatus.ACTIVE || current.version !== policy.version) {
          throw new ConflictException({ message: `Policy ${policyId} changed while the claim was being submitted`, errorCode: ErrorCode.CLAIM_CONCURRENT_MODIFICATION });
        }

        // #1050 — re-read the coverage limit inside the transaction: an admin may have
        // lowered coverageMax after the check above, before this insert.
        const liveProduct = await tx.product.findUnique({
          where: { id: policy.productId },
          select: { coverageMax: true },
        });
        if (liveProduct && policy.coverageXlm.gt(liveProduct.coverageMax)) {
          throw new BadRequestException(
            'Claim amount ' + policy.coverageXlm.toString() + ' exceeds the policy coverage limit of ' + liveProduct.coverageMax.toString(),
          );
        }

        // Duplicate claim guard: prevent double payouts or duplicate in-flight submissions
        const existingClaim = await tx.claim.findFirst({
          where: {
            policyId,
            status: { in: [ClaimStatus.PAID, ClaimStatus.PROCESSING, ClaimStatus.PENDING] },
          },
        });
        if (existingClaim) {
          this.logger.warn(
            `Duplicate claim attempt for policy ${policyId} — existing claim id=${existingClaim.id} status=${existingClaim.status}`,
          );
          throw new ConflictException({ message: 'Claim already exists for this policy', errorCode: ErrorCode.CLAIM_ALREADY_EXISTS });
        }

        return tx.claim.create({
          data: {
            policyId,
            claimant,
            coverageAmount: policy.coverageXlm,
            triggerMet:     false,
            status:         ClaimStatus.PENDING,
          },
        });
      });
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException({ message: 'Claim already exists for this policy', errorCode: ErrorCode.CLAIM_ALREADY_EXISTS });
      }
      if (isSerializationFailure(error)) {
        // Still conflicting after every retry: tell the caller to try again
        // rather than surfacing a 500.
        throw new ConflictException({ message: `Policy ${policyId} is being modified concurrently; retry the claim`, errorCode: ErrorCode.CLAIM_CONCURRENT_MODIFICATION });
      }
      throw error;
    }

    this.claimCountCache.delete(this.claimCountKey(claimant));
    await this.policyStateCache?.invalidate(policyId);
    this.logger.log(`Claim record created: id=${claim.id} policyId=${policyId}`);

    try {
      await this.waitForContractCallSlot();
      const txHash = await this.stellar.invokeContract(
        contractId,
        'submit_claim',
        [
          nativeToScVal(claim.id, { type: 'string' }),
          nativeToScVal(policyId, { type: 'string' }),
          nativeToScVal(claimant, { type: 'string' }),
        ],
      );
      this.logger.log(`Manual claim submitted on-chain: id=${claim.id} txHash=${txHash}`);
      let persisted = false;
      let persistenceError: unknown;
      for (let attempt = 1; attempt <= 3 && !persisted; attempt += 1) {
        try {
          await financialBatch(this.prisma, `claim ${claim.id}`, () => [
            this.prisma.claim.update({ where: { id: claim.id }, data: { status: ClaimStatus.PROCESSING, txHash } }),
            this.auditOp('Claim', claim.id, ClaimStatus.PENDING, ClaimStatus.PROCESSING, `Submitted on-chain, txHash=${txHash}`),
          ]);
          persisted = true;
        } catch (error) {
          persistenceError = error;
          if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 100));
        }
      }
      if (!persisted) throw persistenceError;
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PENDING,
        toStatus: ClaimStatus.PROCESSING,
        timestamp: Date.now(),
        actorId: claimant,
        reason: `Submitted on-chain, txHash=${txHash}`,
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PENDING,
        toStatus: ClaimStatus.PROCESSING,
        actorId: claimant,
        timestamp: Date.now(),
        reason: `Submitted on-chain, txHash=${txHash}`,
      });
      await this.policyStateCache?.invalidate(policyId);
    } catch (err) {
      this.logger.error(`On-chain submission failed for claim ${claim.id}: ${(err as Error).message}`, err);
      // Use FAILED (not REJECTED) for on-chain errors — REJECTED means trigger condition not met (#119)
      await financialBatch(this.prisma, `claim ${claim.id}`, () => [
        this.prisma.claim.update({
          where: { id: claim.id },
          data:  { status: ClaimStatus.FAILED, processedAt: new Date() },
        }),
        this.auditOp('Claim', claim.id, ClaimStatus.PENDING, ClaimStatus.FAILED, 'On-chain submission failed'),
      ]);
      this.webhooks.notifyClaimStatusChange({
        claimId: claim.id,
        fromStatus: ClaimStatus.PENDING,
        toStatus: ClaimStatus.FAILED,
        timestamp: Date.now(),
        actorId: claimant,
        reason: 'On-chain submission failed',
      });
      this.statusEvents?.emitClaimStatusChange?.({
        claimId: claim.id,
        fromStatus: ClaimStatus.PENDING,
        toStatus: ClaimStatus.FAILED,
        actorId: claimant,
        timestamp: Date.now(),
        reason: 'On-chain submission failed',
      });
      await this.policyStateCache?.invalidate(policyId);
    }

    return claim.id;
  }

  async getClaimsByWallet(
    walletAddress: string,
    page = 1,
    limit = 20,
    cursor?: string,
  ): Promise<{
    data: ClaimSummary[];
    total: number;
    page: number;
    limit: number;
    nextCursor?: string | null;
    hasMore?: boolean;
  }> {
    // Clamp to valid bounds; page is 1-based (#114)
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(Math.max(1, limit), 100);
    this.logger.log(`get_claims_by_wallet: ${walletAddress} page=${safePage} limit=${safeLimit} cursor=${cursor ?? 'none'}`);

    // #749 — If a cursor is provided, use cursor-based pagination which avoids slow OFFSET scans
    // on large datasets. Otherwise, fall back to offset pagination for backward compatibility.
    // Fetch safeLimit + 1 items to determine if a next page exists without extra count query.
    //
    // #815 — the cursor is an explicit keyset on the full sort key
    // (submittedAt DESC, id DESC): rows strictly after the cursor row's
    // (submittedAt, id) pair. Prisma's `cursor: { id }` positions on id alone,
    // which with a compound orderBy can skip or repeat rows across pages. The
    // cursor row must belong to the same wallet, so one wallet's cursor can't
    // be used to page through another's claims.
    let keyset: Prisma.ClaimWhereInput = {};
    if (cursor) {
      const anchor = await this.prisma.claim.findFirst({
        where: { id: cursor, claimant: walletAddress },
        select: { id: true, submittedAt: true },
      });
      if (!anchor) {
        throw new BadRequestException('Invalid pagination cursor');
      }
      keyset = {
        OR: [
          { submittedAt: { lt: anchor.submittedAt } },
          { submittedAt: anchor.submittedAt, id: { lt: anchor.id } },
        ],
      };
    }

    const findClaims = this.prisma.claim.findMany({
      where: { claimant: walletAddress, ...keyset },
      orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
      ...(cursor ? {} : { skip: (safePage - 1) * safeLimit }),
      take: safeLimit + 1,
    });

    // #589 — reuse a recent total instead of running COUNT on every request
    const countKey = this.claimCountKey(walletAddress);
    const cached = this.claimCountCache.get(countKey);
    let claims: Awaited<typeof findClaims>;
    let total: number;
    if (cached && cached.expiresAt > Date.now()) {
      claims = await findClaims;
      total = cached.total;
    } else {
      [claims, total] = await this.prisma.$transaction([
        findClaims,
        this.prisma.claim.count({ where: { claimant: walletAddress } }),
      ]);
      // #809 — evict only the oldest entry when full. Clearing the whole map
      // sent every cached wallet back to COUNT(*) on its next request at once.
      // Re-inserting moves this wallet to the end, so eviction follows the
      // order entries were last refreshed.
      this.claimCountCache.delete(countKey);
      if (this.claimCountCache.size >= CLAIM_COUNT_CACHE_MAX_ENTRIES) {
        const oldest = this.claimCountCache.keys().next().value;
        if (oldest !== undefined) this.claimCountCache.delete(oldest);
      }
      this.claimCountCache.set(countKey, { total, expiresAt: Date.now() + CLAIM_COUNT_CACHE_TTL_MS });
    }

    const hasMore = claims.length > safeLimit;
    const paginatedClaims = hasMore ? claims.slice(0, safeLimit) : claims;
    const nextCursor = hasMore && paginatedClaims.length > 0
      ? paginatedClaims[paginatedClaims.length - 1].id
      : null;

    const summaries = paginatedClaims.map((claim) => ({
      id:             claim.id,
      policyId:       claim.policyId,
      claimant:       claim.claimant,
      coverageAmount: claim.coverageAmount.toString(),
      payoutAmount:   claim.payoutAmount?.toString() ?? null,
      triggerMet:     claim.triggerMet,
      status:         claim.status,
      submittedAt:    Math.floor(claim.submittedAt.getTime() / 1000),
      processedAt:    claim.processedAt
        ? Math.floor(claim.processedAt.getTime() / 1000)
        : null,
      txHash:         claim.txHash,
      createdAt:      Math.floor(claim.createdAt.getTime() / 1000),
    }));

    return {
      data: summaries,
      total,
      page: safePage,
      limit: safeLimit,
      nextCursor,
      hasMore,
    };
  }

  async getClaim(claimId: string, viewerWallet?: string): Promise<(ClaimSummary & { policy?: PolicySummary; derivedPolicyState?: DerivedPolicyState | null }) | null> {
    this.logger.log(`get_claim: ${claimId}`);
    const claim = await this.prisma.claim.findUnique({
      where: { id: claimId },
      // #1049 — load only the policy columns the summary uses, not the full row.
      include: {
        policy: {
          select: {
            id: true,
            productId: true,
            policyholder: true,
            coverageXlm: true,
            premiumPaid: true,
            oracleKey: true,
            startTime: true,
            endTime: true,
            status: true,
          },
        },
      },
    });
    if (!claim) return null;
    if (viewerWallet && claim.claimant !== viewerWallet) {
      throw new ForbiddenException({ message: 'Claim belongs to a different wallet', errorCode: ErrorCode.CLAIM_WALLET_MISMATCH });
    }

    let derivedPolicyState: DerivedPolicyState | null = null;
    if (this.policyStateCache) {
      derivedPolicyState = await this.policyStateCache.getDerivedPolicyState(claim.policyId);
    }

    // #791 — the policy's claim count comes from the cached derived state
    // (invalidated on every claim write) instead of a COUNT aggregate on every
    // status query. Only without the cache is it counted directly.
    let claimsCount = 0;
    if (claim.policy) {
      claimsCount =
        derivedPolicyState?.claimsCount ??
        (await this.prisma.claim.count({ where: { policyId: claim.policyId } }));
    }

    const summary: ClaimSummary & { policy?: PolicySummary; derivedPolicyState?: DerivedPolicyState | null } = {
      id:             claim.id,
      policyId:       claim.policyId,
      claimant:       claim.claimant,
      coverageAmount: claim.coverageAmount.toString(),
      payoutAmount:   claim.payoutAmount?.toString() ?? null,
      triggerMet:     claim.triggerMet,
      status:         claim.status,
      submittedAt:    Math.floor(claim.submittedAt.getTime() / 1000),
      processedAt:    claim.processedAt
        ? Math.floor(claim.processedAt.getTime() / 1000)
        : null,
      txHash:         claim.txHash,
      createdAt:      Math.floor(claim.createdAt.getTime() / 1000),
      derivedPolicyState,
    };

    if (claim.policy) {
      summary.policy = {
        id:             claim.policy.id,
        productId:      claim.policy.productId,
        policyholder:   claim.policy.policyholder,
        coverage:       claim.policy.coverageXlm.toString(),
        premiumPaid:    claim.policy.premiumPaid.toString(),
        oracleKey:      claim.policy.oracleKey,
        startTime:      Math.floor(claim.policy.startTime.getTime() / 1000),
        endTime:        Math.floor(claim.policy.endTime.getTime() / 1000),
        status:         claim.policy.status,
        claimsCount,
      };
    }

    return summary;
  }

  /**
   * Get cached derived policy state (#714).
   */
  async getDerivedPolicyState(policyId: string, now?: Date): Promise<DerivedPolicyState | null> {
    if (!this.policyStateCache) {
      return null;
    }
    return this.policyStateCache.getDerivedPolicyState(policyId, now);
  }

  /**
   * Invalidate policy state cache (#714).
   */
  async invalidatePolicyStateCache(policyId: string): Promise<void> {
    if (this.policyStateCache) {
      await this.policyStateCache.invalidate(policyId);
    }
  }
}
