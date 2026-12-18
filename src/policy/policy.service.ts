import { BadRequestException, ConflictException, ForbiddenException, GoneException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, PolicyStatus, ProductStatus, Product, ClaimStatus } from '@prisma/client';
import { TransactionBuilder, Transaction, Address, Operation, rpc as StellarRpc, scValToNative, nativeToScVal } from '@stellar/stellar-sdk';
import { StellarService } from '../stellar/stellar.service';
import { PrismaService } from '../prisma/prisma.service';
import { BuyPolicyDto } from './dto/buy-policy.dto';
import { ConfirmPolicyDto } from './dto/confirm-policy.dto';
import { ConfigService } from '@nestjs/config';
import { transition } from './policy-status.machine';
import { CreateProductDto, UpdateProductDto } from './dto/admin-product.dto';
import { UpdatePolicyDto } from './dto/update-policy.dto';
import { WebhooksService } from '../common/events/webhooks.service';
import { StatusEventsService, PolicyOracleKeyChangeEvent } from '../common/events/status-events.service';
import { nextPremiumRateVersion, snapshotPremiumRate } from './premium-rate-versioning';
import { createHash } from 'crypto';

const STROOPS_PER_XLM = 10_000_000n;

/** Format an integer stroop amount as a 7-decimal XLM string (e.g. 15000000n → "1.5000000"). */
function formatStroops(stroops: bigint): string {
  const sign = stroops < 0n ? '-' : '';
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, '0');
  return `${sign}${whole}.${frac}`;
}

export interface ProductSummary {
  id:           string;
  name:         string;
  category:     string;
  triggerType:  string;
  threshold:    string;
  comparison:   string;
  coverageMin:  string;
  coverageMax:  string;
  premiumRate:  number;
  premiumRateVersion?: number;
  maxDuration:  number;
  status:       string;
}

export interface PolicySummary {
  id:             string;
  productId:      string;
  policyholder:   string;
  coverage:       string;
  // #992 — nullable to match the DB column; getPolicy/findByPolicyholder
  // must not assume every stored or on-chain policy has a non-null premium.
  premiumPaid:    string | null;
  oracleKey:      string;
  startTime:      number;
  endTime:        number;
  status:         string;
  claimsCount:    number;
}

export interface CancellationResult extends PolicySummary {
  /** Pro-rated premium refund owed for the unused coverage period (#351). */
  refundAmountXlm: string;
}

// #622 — simple in-memory TTL cache for product catalog queries.
// Products change infrequently and the list is read on every
// unauthenticated GET /products request; caching avoids a DB round-trip
// on every hit while staying simple (no Redis dependency for this).
//
// #986 — createProduct/updateProduct/deactivateProduct clear this cache,
// but a product inserted or changed via a seed script or direct DB access
// (bypassing those methods) is not seen until this TTL elapses. That is an
// accepted limitation of the current (admin-API-only) invalidation: any
// instance can serve a catalog up to PRODUCT_CACHE_TTL_MS stale after such
// an out-of-band write.
const PRODUCT_CACHE_TTL_MS = 30_000;
interface ProductCacheEntry {
  data: ProductSummary[];
  total: number;
  expiresAt: number;
}

export interface PremiumValidationResult {
  valid: boolean;
  reason?: string;
}

export interface OracleKeyValidationResult {
  valid: boolean;
  reason?: string;
}

// Sanity bounds for calculatePremium inputs. Rate is in basis points (10000 = 100%).
const MAX_PREMIUM_COVERAGE_XLM  = 1_000_000_000;
const MAX_PREMIUM_RATE_BPS      = 10_000;
const MAX_PREMIUM_DURATION_DAYS = 365;
const ORACLE_KEY_MIN_YEAR         = 2020;
/** Stroops per whole unit: pool balances are 7-decimal fixed point (#851). */
const POOL_UNITS_PER_WHOLE = 10_000_000n;

/**
 * PolicyService — reads policy and product data from the Policy Engine contract.
 * Persists purchased policies to the local PostgreSQL database via PrismaService
 * for fast historical queries and frontend reads.
 */
@Injectable()
export class PolicyService {
  private readonly logger = new Logger(PolicyService.name);
  // #834 — per-instance product cache (was module-level, shared across instances and tests).
  private readonly productCache = new Map<string, ProductCacheEntry>();

  constructor(
    private readonly stellar: StellarService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly statusEvents: StatusEventsService,
    private readonly webhooks: WebhooksService,
  ) {}

  /**
   * Calculate the premium for a policy in XLM (whole number, rounded up).
   * Uses basis points: premiumRate 500 = 5%, 100 = 1%.
   *
   * Duration is pro-rated against a 30-day base period to match the
   * PolicyEngine contract's on-chain formula:
   *   premium = ceil(coverage * rate * duration / (10000 * 30))
   */
  calculatePremium(coverageXlm: number | string, premiumRate: number, durationDays: number): string {
    // BigInt cannot overflow, but unbounded inputs make the arithmetic
    // needlessly expensive and can yield a premium that no longer fits in a
    // Number. Reject out-of-range values before converting.
    if (typeof coverageXlm === 'number' && !Number.isInteger(coverageXlm)) {
      throw new BadRequestException(`coverageXlm must be an integer between 1 and ${MAX_PREMIUM_COVERAGE_XLM}`);
    }
    if (typeof coverageXlm === 'string' && !/^\d+$/.test(coverageXlm)) {
      throw new BadRequestException(`coverageXlm must be an integer between 1 and ${MAX_PREMIUM_COVERAGE_XLM}`);
    }
    const coverage = BigInt(coverageXlm);
    if (coverage < 1n || coverage > BigInt(MAX_PREMIUM_COVERAGE_XLM)) {
      throw new BadRequestException(`coverageXlm must be an integer between 1 and ${MAX_PREMIUM_COVERAGE_XLM}`);
    }
    if (!Number.isInteger(premiumRate) || premiumRate < 1 || premiumRate > MAX_PREMIUM_RATE_BPS) {
      throw new BadRequestException(`premiumRate must be an integer between 1 and ${MAX_PREMIUM_RATE_BPS} basis points`);
    }
    if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > MAX_PREMIUM_DURATION_DAYS) {
      throw new BadRequestException(`durationDays must be an integer between 1 and ${MAX_PREMIUM_DURATION_DAYS}`);
    }
    const numerator = coverage * BigInt(premiumRate) * BigInt(durationDays);
    const denominator = BigInt(10000 * 30);
    const floored = numerator / denominator;
    const remainder = numerator % denominator;
    // #598 — ceiling (round-up) is used instead of standard rounding to protect
    // the insurance pool from under-collection. Standard rounding would round
    // down for remainders < 0.5, allowing the pool to collect less than the
    // actuarial cost of coverage. Ceiling ensures the pool always collects at
    // least the full computed premium, keeping it solvent for payouts.
    // #989 — returned as a string (not Number) so premiums above
    // Number.MAX_SAFE_INTEGER aren't silently corrupted by the BigInt→Number cast.
    return (remainder > 0n ? floored + 1n : floored).toString();
  }

  /**
   * Validate the oracleKey format for a given product category.
   * Called during quote generation (buyPolicy) so errors are surfaced immediately.
   * When startTime/endTime are provided, also validates the oracleKey's embedded
   * period aligns with the policy coverage window.
   */
  validateOracleKey(
    oracleKey: string,
    product: ProductSummary,
    startTime?: Date,
    endTime?: Date,
  ): OracleKeyValidationResult {
    if (product.category === 'crop') {
      const cropMatch = oracleKey.match(
        /^rainfall:-?\d+(\.\d+)?,-?\d+(\.\d+)?:(\d{4})-(0[1-9]|1[0-2])$/,
      );
      // Bound the year: an unbounded 20xx match accepts keys for years no
      // policy can cover. Window is ORACLE_KEY_MIN_YEAR .. current year + 10.
      const maxYear = new Date().getUTCFullYear() + 10;
      if (!cropMatch || Number(cropMatch[3]) < ORACLE_KEY_MIN_YEAR || Number(cropMatch[3]) > maxYear) {
        return {
          valid: false,
          reason: `oracleKey format must be rainfall:lat,lng:YYYY-MM for crop products with a year between ${ORACLE_KEY_MIN_YEAR} and ${maxYear}`,
        };
      }
    }
    if (
      product.category === 'flight' &&
      !/^flight:[A-Z0-9]+:20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(oracleKey)
    ) {
      return {
        valid: false,
        reason: 'oracleKey format must be flight:flightNumber:YYYY-MM-DD for flight products',
      };
    }

    if (startTime && endTime) {
      if (product.category === 'crop') {
        const match = oracleKey.match(/:(\d{4}-(?:0[1-9]|1[0-2]))$/);
        if (match) {
          const keyMonth = match[1];
          const monthStart = new Date(keyMonth + '-01T00:00:00.000Z');
          const monthEnd = new Date(monthStart);
          monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);
          if (endTime <= monthStart || startTime >= monthEnd) {
            return {
              valid: false,
              reason: `oracleKey month ${keyMonth} does not overlap with the policy coverage period (${startTime.toISOString().slice(0, 10)} to ${endTime.toISOString().slice(0, 10)})`,
            };
          }
        }
      }
      if (product.category === 'flight') {
        const match = oracleKey.match(/:(\d{4}-\d{2}-\d{2})$/);
        if (match) {
          const keyDate = new Date(match[1] + 'T00:00:00.000Z');
          // #990 — reject non-existent calendar dates (e.g. 2026-02-31 rolls to March).
          if (isNaN(keyDate.getTime()) || keyDate.toISOString().slice(0, 10) !== match[1]) {
            return {
              valid: false,
              reason: `oracleKey date ${match[1]} is not a valid calendar date`,
            };
          }
          if (keyDate < startTime || keyDate > endTime) {
            return {
              valid: false,
              reason: `oracleKey date ${match[1]} falls outside the policy coverage period (${startTime.toISOString().slice(0, 10)} to ${endTime.toISOString().slice(0, 10)})`,
            };
          }
        }
      }
    }

    return { valid: true };
  }

  /**
   * Read the available liquidity from the Risk Pool.
   * We query the USDC token contract's `balance` entry-point for the
   * POLICY_ENGINE_CONTRACT account, which holds the pooled collateral.
   * Returns the balance as a bigint (in XLM-equivalent units, 7-decimal fixed point).
   * Returns null when the contracts are not configured, meaning "unknown —
   * skip the pool check" (#812). It used to return Infinity, which serializes
   * to `null` in JSON and so would surface as a non-number if it ever leaked
   * into a response; callers now handle the unknown case explicitly.
   * Throws an error when RPC fails to prevent invalid liquidity validation.
   */
  async getPoolAvailableBalance(): Promise<bigint | null> {
    const usdcContract = this.config.get<string>('USDC_CONTRACT');
    const policyEngineContract = this.config.get<string>('POLICY_ENGINE_CONTRACT');

    if (!usdcContract || !policyEngineContract) {
      this.logger.warn('USDC_CONTRACT or POLICY_ENGINE_CONTRACT not configured — skipping pool balance check');
      return null;
    }

    try {
      const engineAddress = nativeToScVal(policyEngineContract, { type: 'address' });
      const simResult = await this.stellar.simulateInvoke(usdcContract, 'balance', [engineAddress]);

      if (StellarRpc.Api.isSimulationError(simResult)) {
        this.logger.error(`Pool balance simulation error: ${simResult.error}`);
        throw new Error(`Failed to fetch pool balance: simulation error - ${simResult.error}`);
      }

      const raw = (simResult as StellarRpc.Api.SimulateTransactionSuccessResponse).result?.retval;
      if (!raw) {
        this.logger.error('Pool balance simulation returned no result');
        throw new Error('Failed to fetch pool balance: no result returned');
      }

      const balance = BigInt(scValToNative(raw) as bigint | string);
      this.logger.log(`Pool available balance: ${balance} (7-decimal fixed point)`);
      return balance;
    } catch (err) {
      this.logger.error(`Failed to fetch pool balance: ${(err as Error).message}`);
      throw new Error(`Failed to fetch pool balance: ${(err as Error).message}`);
    }
  }

  /**
   * Validate that a coverage amount falls within the product's allowed range
   * AND does not exceed the pool's available liquidity.
   *
   * Also validates the oracleKey format for the product category so errors
   * are surfaced at quote time (#132).
   */
  async validateCoverage(
    coverageXlm: number | string,
    product: ProductSummary,
    oracleKey?: string,
  ): Promise<PremiumValidationResult> {
    // #743 — Use integer comparison for monetary bounds to avoid floating-point
    // rounding errors. coverageMin/Max are string-formatted integers.
    if (typeof coverageXlm === 'number' && !Number.isInteger(coverageXlm)) {
      return {
        valid: false,
        reason: `Coverage ${coverageXlm} XLM must be an integer`,
      };
    }
    const min = BigInt(product.coverageMin.split('.')[0] || '0');
    const max = BigInt(product.coverageMax.split('.')[0] || '0');
    const coverage = BigInt(coverageXlm);

    if (coverage < min) {
      return {
        valid: false,
        reason: `Coverage ${coverageXlm} XLM is below the minimum ${product.coverageMin} XLM for this product`,
      };
    }

    if (coverage > max) {
      return {
        valid: false,
        reason: `Coverage ${coverageXlm} XLM exceeds the maximum ${product.coverageMax} XLM for this product`,
      };
    }

    // #131 — Reject if coverage exceeds available pool liquidity
    // getPoolAvailableBalance returns 7-decimal fixed point (stroops), while coverage is whole units. Compare in
    // stroops, so a 1 XLM coverage is 10,000,000 stroops and is not treated as 1 stroop (#851).
    const poolBalance = await this.getPoolAvailableBalance();
    if (poolBalance !== null && coverage * POOL_UNITS_PER_WHOLE > poolBalance) {
      const poolWhole = formatStroops(poolBalance);
      return {
        valid: false,
        reason: `Coverage ${coverageXlm} XLM exceeds the pool's available liquidity (${poolWhole} XLM)`,
      };
    }

    // #132 — Validate oracleKey format at quote time if provided
    if (oracleKey !== undefined) {
      const keyValidation = this.validateOracleKey(oracleKey, product);
      if (!keyValidation.valid) {
        return { valid: false, reason: keyValidation.reason };
      }
    }

    return { valid: true };
  }

  /**
   * Validate that the requested coverage does not exceed the pool's available liquidity.
   * Skipped when POOL_CAPACITY_XLM is not configured.
   */
  async validatePoolCapacity(coverageXlm: number): Promise<void> {
    const configuredCapacity = this.config.get<string>('POOL_CAPACITY_XLM');
    const poolCapacity = configuredCapacity ? new Prisma.Decimal(configuredCapacity) : new Prisma.Decimal(0);
    if (poolCapacity.lte(0)) return;

    const result = await this.prisma.policy.aggregate({
      _sum: { coverageXlm: true },
      where: { status: PolicyStatus.ACTIVE },
    });

    const committed = result._sum.coverageXlm ?? new Prisma.Decimal(0);
    const available = poolCapacity.minus(committed);

    if (new Prisma.Decimal(coverageXlm).gt(available)) {
      throw new BadRequestException(
        `Requested coverage ${coverageXlm} XLM exceeds available pool capacity of ${available.toFixed(7)} XLM`,
      );
    }
  }

  /**
   * Persist a newly purchased policy to the database.
   * Called after the on-chain transaction is confirmed.
   */
  async createPolicy(dto: BuyPolicyDto | ConfirmPolicyDto, txHash: string) {
    // nowMs preserves sub-second precision for the DB startTime so two policies
    // purchased in the same wall-clock second get distinct timestamps (#985).
    // nowSeconds is kept for Soroban on-chain timestamp compatibility (#113).
    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1000);
    const endTimeSeconds = nowSeconds + dto.duration * 24 * 3600;
    const now = new Date(nowMs);
    const endTime = new Date(endTimeSeconds * 1000);

    const product = await this.getProductById(dto.productId);
    if (!product) {
      throw new BadRequestException(`Product with ID ${dto.productId} not found or inactive`);
    }

    // #175 — duration is only bounded 1-365 at the DTO level, independent of
    // any specific product's intended risk window. Premium is calculated
    // "regardless of duration" (see calculatePremium), so without this check
    // a policy could extend coverage far past the product's maxDuration with
    // no corresponding premium adjustment.
    if (dto.duration > product.maxDuration) {
      throw new BadRequestException(
        `Duration ${dto.duration} days exceeds product's maximum duration of ${product.maxDuration} days`,
      );
    }

    // validateCoverage now also checks pool liquidity (#131) and oracleKey format (#132)
    const validation = await this.validateCoverage(dto.coverageXlm, product, dto.oracleKey);
    if (!validation.valid) {
      throw new BadRequestException(validation.reason);
    }

    // Temporal oracle key validation: ensure the period embedded in oracleKey
    // aligns with the policy coverage window, preventing the use of known
    // historical readings to game claim evaluation.
    const periodValidation = this.validateOracleKey(dto.oracleKey, product, now, endTime);
    if (!periodValidation.valid) {
      throw new BadRequestException(periodValidation.reason);
    }

    // #824 — a brand-new oracle key has no reading until the worker fetches
    // one, and the worker populates it before claim evaluation. The key's format
    // and coverage period were already validated above, so a missing reading is
    // not grounds to refuse the policy. This replaces the #665 existence check.

    const premiumPaid = this.calculatePremium(dto.coverageXlm, product.premiumRate, dto.duration);
    const rateSnapshot = snapshotPremiumRate({
      premiumRate: product.premiumRate,
      premiumRateVersion: product.premiumRateVersion ?? 1,
    });

    try {
      const policy = await this.prisma.policy.create({
        data: {
          productId:    dto.productId,
          policyholder: dto.walletAddress,
          coverageXlm:  dto.coverageXlm,
          premiumPaid,
          ...rateSnapshot,
          triggerThreshold:  product.threshold,
          triggerComparison: product.comparison,
          oracleKey:    dto.oracleKey,
          startTime:    now,
          endTime,
          status:       PolicyStatus.ACTIVE,
          txHash,
        },
      });

      this.logger.log(`Policy created: id=${policy.id} holder=${dto.walletAddress}`);
      return policy;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const fields = (err.meta?.target as string[] | undefined) ?? [];
        if (fields.includes('txHash')) {
          throw new ConflictException(
            `Transaction ${txHash} has already been used to create a policy`,
          );
        }
        throw new ConflictException(
          'An active policy already exists for this wallet, product, and oracle key',
        );
      }
      throw err;
    }
  }

  /**
   * Submit a signed XDR transaction to the network and persist the policy.
   *
   * Flow:
   *   1. Deserialize the frontend-signed XDR
   *   2. Validate timeBounds.maxTime has not expired
   *   3. Simulate → assembleTransaction → sign (keeper) → sendTransaction
   *   4. Poll getTransaction until SUCCESS or FAILED
   *   5. Create policy record only on SUCCESS
   *
   * Returns the on-chain policyId and txHash on success.
   */
  async confirmAndCreatePolicy(dto: ConfirmPolicyDto, authenticatedWallet: string): Promise<{ policyId: string; txHash: string }> {
    let tx: Transaction;
    try {
      tx = TransactionBuilder.fromXDR(dto.signedXdr, this.stellar.networkPassphrase) as Transaction;
    } catch (err) {
      throw new BadRequestException(
        `signedXdr could not be parsed for network passphrase "${this.stellar.networkPassphrase}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Reject XDRs with no timeBounds or an expired maxTime (#102)
    const nowSeconds = Math.floor(Date.now() / 1000);
    const maxTime = tx.timeBounds?.maxTime ? parseInt(tx.timeBounds.maxTime, 10) : 0;
    if (maxTime <= 0 || maxTime < nowSeconds) {
      throw new GoneException('Signed XDR has expired; please request a new transaction to sign');
    }

    // Validate XDR source matches both the JWT-verified wallet and the DTO field (#112, #687)
    this.stellar.validateTransactionSource(tx, authenticatedWallet, {
      method: 'confirmAndCreatePolicy',
      userId: authenticatedWallet,
    });

    const canonicalDtoWallet = this.stellar.validateAccountAddress(dto.walletAddress, 'request walletAddress');
    const canonicalAuthWallet = this.stellar.validateAccountAddress(authenticatedWallet, 'authenticated wallet');
    if (canonicalDtoWallet !== canonicalAuthWallet) {
      this.logger.warn(
        `Request walletAddress mismatch in confirmAndCreatePolicy: user=${authenticatedWallet} attempted=${dto.walletAddress}`,
      );
      throw new ForbiddenException('Forbidden: Transaction source account does not match authenticated user');
    }

    // Validate there is at least one operation
    if (!tx.operations || tx.operations.length === 0) {
      throw new BadRequestException('Transaction must contain at least one operation');
    }

    const firstOp = tx.operations[0];

    // Validate it is invokeContractFunction (invokeHostFunction in SDK)
    if (firstOp.type !== 'invokeHostFunction') {
      throw new BadRequestException(
        `Expected first operation type to be invokeHostFunction, got ${firstOp.type}`
      );
    }

    const invokeOp = firstOp as Operation.InvokeHostFunction;
    const hostFunc = invokeOp.func;
    if (!hostFunc || hostFunc.switch().name !== 'hostFunctionTypeInvokeContract') {
      throw new BadRequestException('Transaction does not invoke a contract function');
    }

    const invokeContract = hostFunc.invokeContract();
    
    let contractIdStr: string;
    try {
      contractIdStr = Address.fromScAddress(invokeContract.contractAddress()).toString();
    } catch (e) {
      throw new BadRequestException('Invalid contract address in transaction');
    }

    const expectedContract = this.config.get<string>('POLICY_ENGINE_CONTRACT');
    if (!expectedContract) {
      throw new BadRequestException('POLICY_ENGINE_CONTRACT is not configured on the server');
    }

    if (contractIdStr !== expectedContract) {
      throw new BadRequestException(
        `Transaction targets contract ${contractIdStr}, expected POLICY_ENGINE_CONTRACT (${expectedContract})`
      );
    }

    const functionName = invokeContract.functionName().toString();
    if (functionName !== 'buy_policy') {
      throw new BadRequestException(
        `Transaction calls function '${functionName}', expected 'buy_policy'`
      );
    }

    // Validate XDR args match the expected DTO parameters (#122) and
    // derive persisted policy fields from decoded on-chain args (#167).
    // buy_policy(product_id: String, coverage: i128, oracle_key: String)
    const args = invokeContract.args();
    if (!args || args.length < 3) {
      throw new BadRequestException('buy_policy transaction must have at least 3 arguments (product_id, coverage, oracle_key)');
    }
    let xdrProductId: string;
    let xdrCoverage: string;
    let xdrOracleKey: string;
    try {
      xdrProductId  = String(scValToNative(args[0]));
      xdrCoverage   = String(scValToNative(args[1]));
      xdrOracleKey  = String(scValToNative(args[2]));

      if (xdrProductId !== dto.productId) {
        throw new BadRequestException(
          `XDR productId (${xdrProductId}) does not match request productId (${dto.productId})`
        );
      }
      if (xdrCoverage !== String(dto.coverageXlm)) {
        throw new BadRequestException(
          `XDR coverage (${xdrCoverage}) does not match request coverage (${dto.coverageXlm})`
        );
      }
      if (xdrOracleKey !== dto.oracleKey) {
        throw new BadRequestException(
          `XDR oracleKey (${xdrOracleKey}) does not match request oracleKey (${dto.oracleKey})`
        );
      }
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException('Failed to decode buy_policy arguments from XDR');
    }

    const sendResult = await this.stellar.simulateAssembleAndSend(tx, authenticatedWallet);
    if (sendResult.status === 'ERROR') {
      throw new Error(`On-chain submission failed: ${JSON.stringify(sendResult.errorResult)}`);
    }

    this.logger.log(`Transaction submitted: txHash=${sendResult.hash} status=${sendResult.status}`);

    // DUPLICATE means the network already has this transaction; it must be
    // awaited exactly like PENDING rather than falling through unconfirmed (#174).
    if (
      sendResult.status === 'TRY_AGAIN_LATER' ||
      sendResult.status === 'PENDING' ||
      (sendResult.status as string) === 'DUPLICATE'
    ) {
      const txResult = await this.stellar.waitForTransaction(sendResult.hash);
      if (!txResult || txResult.status !== 'SUCCESS') {
        throw new BadRequestException(`Transaction ${sendResult.hash} did not confirm on-chain`);
      }
      this.logger.log(`Transaction confirmed on-chain: txHash=${sendResult.hash}`);
    }

    // Derive persisted fields from on-chain decoded args, not from client-supplied DTO (#167)
    const chainDto = {
      ...dto,
      productId:  xdrProductId,
      coverageXlm: xdrCoverage as unknown as number,
      oracleKey:  xdrOracleKey,
    };
    const policy = await this.createPolicy(chainDto, sendResult.hash);
    this.logger.log(`Policy created: id=${policy.id} txHash=${sendResult.hash}`);
    return { policyId: policy.id, txHash: sendResult.hash };
  }

  /**
   * Find policies for a policyholder from the local database with pagination.
   */
  async findByPolicyholder(address: string, page: number = 1, limit: number = 20) {
    const take = Math.min(limit, 100);
    const skip = (page - 1) * take;

    // #779 — use select instead of include so the query fetches only the
    // columns that PolicySummary actually maps, avoiding an eager load of
    // full relation rows (product, etc.) that the list view never displays.
    // _count.claims is a lightweight aggregate, not a full relation load.
    const [policies, total] = await this.prisma.$transaction([
      this.prisma.policy.findMany({
        where: { policyholder: address },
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
          _count: {
            select: { claims: true },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
        skip,
      }),
      this.prisma.policy.count({ where: { policyholder: address } }),
    ]);

    this.logger.log(`findByPolicyholder: ${address} → ${policies.length}/${total} policies (page ${page})`);
    return { policies, total };
  }

  async getProductById(id: string): Promise<ProductSummary | null> {
    const product = await this.prisma.product.findFirst({
      where: { id, status: 'ACTIVE' },
    });
    if (!product) return null;
    return {
      id:          product.id,
      name:        product.name,
      category:    product.category,
      triggerType: product.triggerType,
      threshold:   product.threshold.toString(),
      comparison:  product.comparison,
      coverageMin: product.coverageMin.toString(),
      coverageMax: product.coverageMax.toString(),
      premiumRate: product.premiumRate,
      premiumRateVersion: product.premiumRateVersion,
      maxDuration: product.maxDuration,
      status:      product.status,
    };
  }

  async getActiveProducts(
    page: number = 1,
    limit: number = 20,
    options?: { skipCache?: boolean },
  ): Promise<{ data: ProductSummary[]; total: number; page: number; limit: number }> {
    const take = Math.min(limit, 100);
    const skip = (page - 1) * take;

    // #622 — serve from cache when the query fits the default page (first
    // page, default limit). Non-default pages always hit the DB because
    // caching every possible pagination combination is not worthwhile.
    const cacheKey = `${page}:${take}`;
    const now = Date.now();
    const cached = this.productCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      this.logger.debug(`get_active_products: cache hit (page=${page} limit=${take})`);
      return { data: cached.data, total: cached.total, page, limit: take };
    }

    this.logger.log(`get_active_products: page=${page} limit=${limit}`);

    const [dbProducts, total] = await this.prisma.$transaction([
      // #757 — select only the columns mapProduct/the response actually uses,
      // instead of fetching full rows on this high-traffic public endpoint.
      this.prisma.product.findMany({
        where: { status: 'ACTIVE' },
        select: {
          id: true, name: true, category: true, triggerType: true,
          threshold: true, comparison: true, coverageMin: true,
          coverageMax: true, premiumRate: true, premiumRateVersion: true,
          maxDuration: true, status: true,
        },
        take,
        skip,
        orderBy: [{ name: 'asc' }],
      }),
      this.prisma.product.count({ where: { status: 'ACTIVE' } }),
    ]);

    const data = dbProducts.map((product) => ({
      id:          product.id,
      name:        product.name,
      category:    product.category,
      triggerType: product.triggerType,
      threshold:   product.threshold.toString(),
      comparison:  product.comparison,
      coverageMin: product.coverageMin.toString(),
      coverageMax: product.coverageMax.toString(),
      premiumRate: product.premiumRate,
      premiumRateVersion: product.premiumRateVersion,
      maxDuration: product.maxDuration,
      status:      product.status,
    }));

    // #622 — store in cache with TTL
    this.productCache.set(cacheKey, { data, total, expiresAt: now + PRODUCT_CACHE_TTL_MS });

    this.logger.log(`get_active_products: ${data.length}/${total} products (page ${page})`);
    return { data, total, page, limit: take };
  }

  async getPolicy(policyId: string): Promise<PolicySummary | null> {
    this.logger.log(`get_policy: ${policyId}`);
    // Try database first
    // #757 — select only what the PolicySummary mapping below reads, instead
    // of the full row (this runs on every detail view and every SSE heartbeat).
    const dbPolicy = await this.prisma.policy.findUnique({
      where: { id: policyId },
      select: {
        id: true, productId: true, policyholder: true, coverageXlm: true,
        premiumPaid: true, oracleKey: true, startTime: true, endTime: true,
        status: true,
        _count: { select: { claims: true } },
      },
    });
    if (dbPolicy) {
      return {
        id:           dbPolicy.id,
        productId:    dbPolicy.productId,
        policyholder: dbPolicy.policyholder,
        coverage:     dbPolicy.coverageXlm.toString(),
        premiumPaid:  dbPolicy.premiumPaid?.toString() ?? null,
        oracleKey:    dbPolicy.oracleKey,
        startTime:    Math.floor(dbPolicy.startTime.getTime() / 1000),
        endTime:      Math.floor(dbPolicy.endTime.getTime() / 1000),
        status:       dbPolicy.status,
        claimsCount:  (dbPolicy as any)._count?.claims ?? 0,
      };
    }
    // #216 — DB is the source of truth for reads, but a policy created directly
    // on-chain (or a DB row lost to an incident) should still be readable via
    // the policy-engine contract's own get_policy view. Mirrors the
    // simulateInvoke/isSimulationError/scValToNative pattern already used by
    // getPoolAvailableBalance above.
    const policyEngineContract = this.config.get<string>('POLICY_ENGINE_CONTRACT');
    if (!policyEngineContract) {
      this.logger.warn('POLICY_ENGINE_CONTRACT not configured — cannot fall back to on-chain read');
      return null;
    }

    try {
      const simResult = await this.stellar.simulateInvoke(
        policyEngineContract,
        'get_policy',
        [nativeToScVal(policyId, { type: 'string' })],
      );

      if (StellarRpc.Api.isSimulationError(simResult)) {
        this.logger.warn(`get_policy on-chain fallback simulation error for ${policyId}: ${simResult.error}`);
        return null;
      }

      const raw = (simResult as StellarRpc.Api.SimulateTransactionSuccessResponse).result?.retval;
      if (!raw) {
        this.logger.warn(`get_policy on-chain fallback returned no result for ${policyId}`);
        return null;
      }

      // Soroban #[contracttype] structs decode to a plain object keyed by
      // their Rust field names (snake_case), not the camelCase used in
      // PolicySummary/Prisma — mapped explicitly below.
      const onChain = scValToNative(raw) as {
        product_id: string;
        policyholder: string;
        coverage: string | number | bigint;
        premium_paid: string | number | bigint;
        oracle_key: string;
        start_time: string | number | bigint;
        end_time: string | number | bigint;
        status: string;
      };

      return {
        id:           policyId,
        productId:    onChain.product_id,
        policyholder: onChain.policyholder,
        coverage:     String(onChain.coverage),
        premiumPaid:  onChain.premium_paid != null ? String(onChain.premium_paid) : null,
        oracleKey:    onChain.oracle_key,
        startTime:    Number(onChain.start_time),
        endTime:      Number(onChain.end_time),
        status:       onChain.status,
        claimsCount:  0,
      };
    } catch (err) {
      this.logger.warn(`get_policy on-chain fallback failed for ${policyId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * #740 — Cursor-based query for streaming policies export without high memory usage.
   */
  async findAll(params: {
    where?: { policyholder: string };
    take?: number;
    skip?: number;
    cursor?: { id: string };
    orderBy?: { id: 'asc' | 'desc' };
  }): Promise<Array<{ id: string; status: string; premium: string; coverage: string; createdAt: Date }>> {
    const policies = await this.prisma.policy.findMany({
      where: params.where,
      take: params.take,
      skip: params.skip,
      cursor: params.cursor,
      orderBy: params.orderBy,
    });
    return policies.map((p) => ({
      id: p.id,
      status: p.status,
      premium: p.premiumPaid ? p.premiumPaid.toString() : '0',
      coverage: p.coverageXlm ? p.coverageXlm.toString() : '0',
      createdAt: p.createdAt,
    }));
  }

  /**
   * #731 — Full-text search for policies using PostgreSQL to_tsvector / to_tsquery and ts_rank.
   * Leverages GIN index on Policy to avoid seq scans and maintain search relevance.
   */
  async searchPolicies(
    query: string,
    walletAddress: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<{ data: PolicySummary[]; total: number; page: number; limit: number }> {
    const clampedLimit = Math.min(Math.max(1, limit), 100);
    const offset = (Math.max(1, page) - 1) * clampedLimit;
    const sanitizedQuery = (query || '').trim();

    if (!sanitizedQuery) {
      return this.getUserPolicies(walletAddress, page, clampedLimit);
    }

    const start = Date.now();
    try {
      // #987 — walletAddress is now required (always the JWT-authenticated
      // wallet), so this search can never fall through to an unscoped,
      // cross-tenant query.
      const walletClause = Prisma.sql`AND p."policyholder" = ${walletAddress}`;

      const rows = await this.prisma.$queryRaw<Array<any>>`
        SELECT p.*,
          (SELECT count(*)::int FROM "Claim" c WHERE c."policyId" = p.id) AS "claimsCount",
          ts_rank(to_tsvector('english', coalesce(p."oracleKey", '') || ' ' || coalesce(p."policyholder", '') || ' ' || coalesce(p."txHash", '')), plainto_tsquery('english', ${sanitizedQuery})) AS relevance
        FROM "Policy" p
        WHERE to_tsvector('english', coalesce(p."oracleKey", '') || ' ' || coalesce(p."policyholder", '') || ' ' || coalesce(p."txHash", '')) @@ plainto_tsquery('english', ${sanitizedQuery})
        ${walletClause}
        ORDER BY relevance DESC, p."createdAt" DESC
        LIMIT ${clampedLimit} OFFSET ${offset}
      `;

      const countResult = await this.prisma.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT count(*)::int AS count
        FROM "Policy" p
        WHERE to_tsvector('english', coalesce(p."oracleKey", '') || ' ' || coalesce(p."policyholder", '') || ' ' || coalesce(p."txHash", '')) @@ plainto_tsquery('english', ${sanitizedQuery})
        ${walletClause}
      `;

      const total = Number(countResult[0]?.count ?? 0);
      const elapsedMs = Date.now() - start;
      // #988 — the raw query may contain PII; log only its length and a hash
      // so search performance is still traceable without exposing user input.
      const queryHash = createHash('sha256').update(sanitizedQuery, 'utf8').digest('hex').slice(0, 12);
      this.logger.log(`[#731 perf] Full-text policy search executed in ${elapsedMs}ms for query len=${sanitizedQuery.length} hash=${queryHash} (found ${total} records)`);

      const data: PolicySummary[] = rows.map((p) => ({
        id: p.id,
        productId: p.productId,
        policyholder: p.policyholder,
        coverage: p.coverageXlm?.toString() ?? '0',
        premiumPaid: p.premiumPaid?.toString() ?? '0',
        oracleKey: p.oracleKey,
        startTime: Math.floor(new Date(p.startTime).getTime() / 1000),
        endTime: Math.floor(new Date(p.endTime).getTime() / 1000),
        status: p.status,
        claimsCount: Number(p.claimsCount ?? 0),
      }));

      return { data, total, page, limit: clampedLimit };
    } catch (err) {
      this.logger.warn(`Full-text search fallback triggered: ${(err as Error).message}`);
      const where: Prisma.PolicyWhereInput = {
        policyholder: walletAddress,
        OR: [
          { oracleKey: { contains: sanitizedQuery, mode: 'insensitive' } },
          { policyholder: { contains: sanitizedQuery, mode: 'insensitive' } },
          { txHash: { contains: sanitizedQuery, mode: 'insensitive' } },
        ],
      };
      const [policies, total] = await Promise.all([
        this.prisma.policy.findMany({
          where,
          take: clampedLimit,
          skip: offset,
          orderBy: { createdAt: 'desc' },
          include: { _count: { select: { claims: true } } },
        }),
        this.prisma.policy.count({ where }),
      ]);
      const data: PolicySummary[] = policies.map((p) => ({
        id: p.id,
        productId: p.productId,
        policyholder: p.policyholder,
        coverage: p.coverageXlm.toString(),
        premiumPaid: p.premiumPaid?.toString() ?? null,
        oracleKey: p.oracleKey,
        startTime: Math.floor(p.startTime.getTime() / 1000),
        endTime: Math.floor(p.endTime.getTime() / 1000),
        status: p.status,
        claimsCount: p._count?.claims ?? 0,
      }));
      return { data, total, page, limit: clampedLimit };
    }
  }

  async getUserPolicies(
    walletAddress: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<{ data: PolicySummary[]; total: number; page: number; limit: number }> {
    this.logger.log(`get_user_policies: ${walletAddress} page=${page} limit=${limit}`);
    const clampedLimit = Math.min(limit, 100);
    const { policies: dbPolicies, total } = await this.findByPolicyholder(walletAddress, page, clampedLimit);
    const data = dbPolicies.map((p) => ({
      id:           p.id,
      productId:    p.productId,
      policyholder: p.policyholder,
      coverage:     p.coverageXlm.toString(),
      premiumPaid:  p.premiumPaid?.toString() ?? null,
      oracleKey:    p.oracleKey,
      startTime:    Math.floor(p.startTime.getTime() / 1000),
      endTime:      Math.floor(p.endTime.getTime() / 1000),
      status:       p.status,
      claimsCount:  (p as any)._count?.claims ?? 0,
    }));
    return { data, total, page, limit: clampedLimit };
  }

  /**
   * Compute the pro-rated premium refund owed for cancelling before the
   * policy's coverage period has fully elapsed (#351): premiumPaid scaled
   * by the fraction of coverage days remaining, floored to 7-decimal fixed
   * point so a rounding-up can't ever refund more than was actually paid.
   *
   * This is calculation only -- it does not execute a transfer. No refund
   * entrypoint exists on the Policy Engine contract in this codebase
   * (unlike buy_policy/process_claim/submit_claim, which are real, callable
   * functions this service already invokes), so actually paying it out
   * on-chain would mean inventing a contract interface with no way to
   * verify it's correct. The computed amount is surfaced in the
   * cancellation response for manual/off-chain processing until a real
   * refund entrypoint exists.
   *
   * #488 — computed in integer stroops (1 XLM = 10^7) with BigInt, like
   * calculatePremium, instead of `Math.floor(premium * fraction * 1e7)`,
   * which loses precision once the intermediate product nears
   * Number.MAX_SAFE_INTEGER. The premium is taken as a Decimal (or its
   * string form) so it never passes through a float, and the result is
   * returned as a 7-decimal string for the same reason.
   */
  calculateProRatedRefund(
    premiumPaidXlm: Prisma.Decimal | string | number,
    startTime: Date,
    endTime: Date,
    now: Date = new Date(),
  ): string {
    const totalMs = BigInt(endTime.getTime() - startTime.getTime());
    if (totalMs <= 0n) return formatStroops(0n);
    let remainingMs = BigInt(Math.max(0, endTime.getTime() - now.getTime()));
    if (remainingMs > totalMs) remainingMs = totalMs;

    const premiumStroops = BigInt(
      new Prisma.Decimal(premiumPaidXlm).mul(STROOPS_PER_XLM.toString()).toFixed(0, Prisma.Decimal.ROUND_DOWN),
    );
    // BigInt division truncates, so the refund is floored to the stroop and
    // can never exceed what was actually paid.
    return formatStroops((premiumStroops * remainingMs) / totalMs);
  }

  /**
   * #1041 — single audit-write path for the post-update audit rows. Retries
   * once, then logs a distinctive AUDIT_WRITE_FAILED error with full context
   * so a hole in the compliance trail is alertable rather than silent. It still
   * never blocks the already-committed state change.
   */
  private async writeAuditLog(data: Prisma.AuditLogUncheckedCreateInput): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.prisma.auditLog.create({ data });
        return;
      } catch (err) {
        if (attempt === 2) {
          this.logger.error(
            `AUDIT_WRITE_FAILED entity=${data.entityType}:${data.entityId} to=${data.toStatus ?? 'n/a'} actor=${data.actor ?? 'n/a'}`,
            err instanceof Error ? err.stack : String(err),
          );
        }
      }
    }
  }

  /**
   * Cancel an ACTIVE policy (#346). Policyholders had no way to voluntarily
   * give up coverage even though ACTIVE → CANCELLED is a defined transition.
   *
   * The status check is enforced twice: once up front via transition() for a
   * clear error message, and again as the WHERE clause of an atomic
   * updateMany so a concurrent transition (e.g. a claim entering PROCESSING)
   * can't race the cancellation -- mirrors the ACTIVE→PROCESSING gate in
   * ClaimsService.
   */
  async cancelPolicy(policyId: string, authenticatedWallet: string): Promise<CancellationResult> {
    const existing = await this.prisma.policy.findUnique({
      where: { id: policyId },
      include: { _count: { select: { claims: true } } },
    });
    if (!existing) {
      throw new NotFoundException(`Policy ${policyId} not found`);
    }
    if (existing.policyholder !== authenticatedWallet) {
      throw new ForbiddenException(`Wallet ${authenticatedWallet} does not own policy ${policyId}`);
    }

    transition(existing.status, PolicyStatus.CANCELLED);

    const refundAmountXlm = this.calculateProRatedRefund(
      existing.premiumPaid,
      existing.startTime,
      existing.endTime,
    );

    const result = await this.prisma.policy.updateMany({
      // #1082 — also require no in-flight claim. Without this, a claim can be
      // inserted PENDING (policy still ACTIVE) and then this cancel races it:
      // the policy is cancelled here while the claim goes on to PROCESSING/PAID
      // against a policy that is no longer active.
      where: {
        id: policyId,
        status: PolicyStatus.ACTIVE,
        claims: { none: { status: { in: [ClaimStatus.PENDING, ClaimStatus.PROCESSING] } } },
      },
      data:  { status: PolicyStatus.CANCELLED, version: { increment: 1 } },
    });
    if (result.count === 0) {
      throw new ConflictException(
        `Policy ${policyId} is no longer ACTIVE and cannot be cancelled`,
      );
    }
    // #493 — notify SSE subscribers (and webhooks) immediately after the
    // atomic status change, before any other I/O, so real-time delivery is
    // never delayed or blocked by the audit-log write below.
    this.statusEvents.emitPolicyStatusChange(policyId, PolicyStatus.CANCELLED);
    this.webhooks.notifyPolicyStatusChange({
      policyId,
      fromStatus: PolicyStatus.ACTIVE,
      toStatus: PolicyStatus.CANCELLED,
      timestamp: Date.now(),
    });

    // #350 — best-effort audit write after the guarded update succeeds;
    // not folded into the update itself so the cancellation can't be
    // blocked by an audit-log write failure.
    await this.writeAuditLog({
      entityType: 'Policy',
      entityId:   policyId,
      fromStatus: PolicyStatus.ACTIVE,
      toStatus:   PolicyStatus.CANCELLED,
      reason:     `Policyholder-initiated cancellation; refund owed: ${refundAmountXlm} XLM`,
      actor:      authenticatedWallet,
    });

    // #823 — build the response from the row we just cancelled, not a second
    // read. A concurrent change between the update and a re-read would make the
    // response show that change instead of this cancellation.
    const updated = { ...existing, status: PolicyStatus.CANCELLED };
    return {
      id:              updated.id,
      productId:       updated.productId,
      policyholder:    updated.policyholder,
      coverage:        updated.coverageXlm.toString(),
      premiumPaid:     updated.premiumPaid.toString(),
      oracleKey:       updated.oracleKey,
      startTime:       Math.floor(updated.startTime.getTime() / 1000),
      endTime:         Math.floor(updated.endTime.getTime() / 1000),
      status:          updated.status,
      claimsCount:     updated._count?.claims ?? 0,
      refundAmountXlm,
    };
  }

  /**
   * Update a policy (e.g. change oracleKey) (#717).
   *
   * If oracleKey is changing:
   *  1. Validates the new key against product rules and temporal coverage.
   *  2. Commits the update to the database.
   *  3. AFTER the database update succeeds, emits a PolicyOracleKeyChangeEvent
   *     and notifies webhooks.
   *  4. If the database update fails/rolls back, no event is emitted.
   *  5. If oracleKey is omitted or unchanged (no-op), no event is emitted.
   */
  async updatePolicy(
    id: string,
    dto: UpdatePolicyDto,
    actor?: string | null,
    correlationId?: string | null,
  ): Promise<PolicySummary> {
    const existing = await this.prisma.policy.findUnique({
      where: { id },
      include: {
        product: true,
        _count: {
          select: { claims: true },
        },
      },
    });

    if (!existing) {
      throw new NotFoundException(`Policy ${id} not found`);
    }

    const startTime = dto.startTime === undefined ? existing.startTime : new Date(dto.startTime * 1000);
    const endTime = dto.endTime === undefined ? existing.endTime : new Date(dto.endTime * 1000);
    if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(endTime.getTime())) {
      throw new BadRequestException('startTime and endTime must be valid Unix timestamps in seconds');
    }
    if (endTime <= startTime) {
      throw new BadRequestException('endTime must be after startTime');
    }

    const isOracleKeyChanged = dto.oracleKey !== undefined && dto.oracleKey !== null && dto.oracleKey !== existing.oracleKey;
    const isStartTimeChanged = startTime.getTime() !== existing.startTime.getTime();
    const isEndTimeChanged = endTime.getTime() !== existing.endTime.getTime();

    // #991 — createPolicy bounds duration by product.maxDuration; re-check it
    // here too, or updatePolicy could extend coverage past that bound with no
    // corresponding premium adjustment.
    if (isStartTimeChanged || isEndTimeChanged) {
      const durationDays = (endTime.getTime() - startTime.getTime()) / (24 * 3600 * 1000);
      if (durationDays > existing.product.maxDuration) {
        throw new BadRequestException(
          `Duration ${durationDays} days exceeds product's maximum duration of ${existing.product.maxDuration} days`,
        );
      }
    }

    if (!isOracleKeyChanged && !isStartTimeChanged && !isEndTimeChanged) {
      return {
        id:           String(existing.id),
        productId:    existing.productId,
        policyholder: existing.policyholder,
        coverage:     existing.coverageXlm.toString(),
        premiumPaid:  existing.premiumPaid.toString(),
        oracleKey:    existing.oracleKey,
        startTime:    Math.floor(existing.startTime.getTime() / 1000),
        endTime:      Math.floor(existing.endTime.getTime() / 1000),
        status:       existing.status,
        claimsCount:  (existing as any)._count?.claims ?? 0,
      };
    }

    const newOracleKey = dto.oracleKey ?? existing.oracleKey;
    const keyValidation = this.validateOracleKey(
      newOracleKey,
      this.mapProduct(existing.product),
      startTime,
      endTime,
    );
    if (!keyValidation.valid) {
      throw new BadRequestException(keyValidation.reason);
    }

    // Commit change to DB. #810 — guarded on the version read above, like
    // cancelPolicy/autoProcess: a concurrent status change (e.g. a claim
    // moving the policy to PROCESSING) bumps the version, so this write fails
    // with P2025 instead of silently overwriting the newer row.
    let updated;
    try {
      updated = await this.prisma.policy.update({
        where: { id, version: existing.version },
        data: {
          ...(isOracleKeyChanged ? { oracleKey: newOracleKey } : {}),
          ...(isStartTimeChanged ? { startTime } : {}),
          ...(isEndTimeChanged ? { endTime } : {}),
          version: { increment: 1 },
        },
        include: {
          _count: {
            select: { claims: true },
          },
        },
      });
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2025') {
        throw new ConflictException(
          `Policy ${id} was modified concurrently; reload it and retry the update`,
        );
      }
      throw err;
    }

    if (isOracleKeyChanged) {
      const oldOracleKey = existing.oracleKey;
      const event: PolicyOracleKeyChangeEvent = {
        policyId: String(updated.id),
        oldOracleKey,
        newOracleKey,
        actor: actor ?? null,
        timestamp: Date.now(),
        correlationId: correlationId ?? null,
      };

      this.statusEvents.emitPolicyOracleKeyChange(event);
      this.webhooks.notifyPolicyOracleKeyChange(event).catch((err) => {
        this.logger.error(`Failed to dispatch oracle key change webhook for policy ${id}: ${err.message}`);
      });
    }

    const changes = [
      ...(isOracleKeyChanged ? [`oracle key from "${existing.oracleKey}" to "${newOracleKey}"`] : []),
      ...(isStartTimeChanged ? ['start time'] : []),
      ...(isEndTimeChanged ? ['end time'] : []),
    ];
    await this.writeAuditLog({
      entityType: 'Policy',
      entityId: id,
      // Field updates are not status transitions (#847): record null statuses.
      fromStatus: null,
      toStatus: null,
      reason: `Updated ${changes.join(' and ')} by ${actor ?? 'system'}`,
      actor: actor ?? 'system',
    });

    return {
      id:           String(updated.id),
      productId:    updated.productId,
      policyholder: updated.policyholder,
      coverage:     updated.coverageXlm.toString(),
      premiumPaid:  updated.premiumPaid.toString(),
      oracleKey:    updated.oracleKey,
      startTime:    Math.floor(updated.startTime.getTime() / 1000),
      endTime:      Math.floor(updated.endTime.getTime() / 1000),
      status:       updated.status,
      claimsCount:  (updated as any)._count?.claims ?? 0,
    };
  }

  // #347 — products could previously only be managed via the seed script or
  // direct DB manipulation; these give admins (OperatorAuthGuard-gated in
  // the controller) a way to create, update, and deactivate products
  // through the API.

  async createProduct(dto: CreateProductDto): Promise<ProductSummary> {
    // #622 — invalidate product cache after admin mutation
    this.productCache.clear();
    const product = await this.prisma.product.create({
      data: {
        name:         dto.name,
        category:     dto.category,
        triggerType:  dto.triggerType,
        threshold:    dto.threshold,
        comparison:   dto.comparison,
        coverageMin:  dto.coverageMin,
        coverageMax:  dto.coverageMax,
        premiumRate:  dto.premiumRate,
        premiumRateVersion: 1,
        maxDuration:  dto.maxDuration,
        status:       dto.status ?? ProductStatus.ACTIVE,
      },
    });
    this.logger.log(`Admin created product ${product.id} (${product.name})`);
    return this.mapProduct(product);
  }

  async updateProduct(id: string, dto: UpdateProductDto): Promise<ProductSummary> {
    // #622 — invalidate product cache after admin mutation
    this.productCache.clear();
    const existing = await this.prisma.product.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Product ${id} not found`);
    }
    const product = await this.prisma.product.update({
      where: { id },
      data: {
        ...(dto.name         !== undefined ? { name: dto.name } : {}),
        ...(dto.category     !== undefined ? { category: dto.category } : {}),
        ...(dto.triggerType  !== undefined ? { triggerType: dto.triggerType } : {}),
        ...(dto.threshold    !== undefined ? { threshold: dto.threshold } : {}),
        ...(dto.comparison   !== undefined ? { comparison: dto.comparison } : {}),
        ...(dto.coverageMin  !== undefined ? { coverageMin: dto.coverageMin } : {}),
        ...(dto.coverageMax  !== undefined ? { coverageMax: dto.coverageMax } : {}),
        ...(dto.premiumRate  !== undefined ? {
          premiumRate: dto.premiumRate,
          premiumRateVersion: nextPremiumRateVersion(existing, dto.premiumRate),
        } : {}),
        ...(dto.maxDuration  !== undefined ? { maxDuration: dto.maxDuration } : {}),
        ...(dto.status       !== undefined ? { status: dto.status } : {}),
      },
    });
    this.logger.log(`Admin updated product ${product.id}`);
    this.statusEvents.emitProductUpdate(product.id);
    return this.mapProduct(product);
  }

  /** Deactivate a product (soft delete — existing policies still reference it). */
  async deactivateProduct(id: string): Promise<ProductSummary> {
    // #622 — invalidate product cache after admin mutation
    this.productCache.clear();
    const existing = await this.prisma.product.findUnique({ where: { id } });
    if (!existing) {
      throw new NotFoundException(`Product ${id} not found`);
    }
    const product = await this.prisma.product.update({
      where: { id },
      data: { status: ProductStatus.INACTIVE },
    });
    this.logger.log(`Admin deactivated product ${product.id}`);
    this.statusEvents.emitProductUpdate(product.id);
    return this.mapProduct(product);
  }

  private mapProduct(product: Product): ProductSummary {
    return {
      id:          product.id,
      name:        product.name,
      category:    product.category,
      triggerType: product.triggerType,
      threshold:   product.threshold.toString(),
      comparison:  product.comparison,
      coverageMin: product.coverageMin.toString(),
      coverageMax: product.coverageMax.toString(),
      premiumRate: product.premiumRate,
      premiumRateVersion: product.premiumRateVersion,
      maxDuration: product.maxDuration,
      status:      product.status,
    };
  }
}
