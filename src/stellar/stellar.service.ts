import { Injectable, Logger, HttpException, HttpStatus, BadRequestException, ForbiddenException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  Networks,
  Keypair,
  TransactionBuilder,
  Transaction,
  FeeBumpTransaction,
  BASE_FEE,
  Operation,
  Contract,
  StrKey,
  rpc as StellarRpc,
  Horizon,
  xdr,
  Memo,
} from "@stellar/stellar-sdk";
import {
  HorizonCircuitBreaker,
  HorizonTimeoutError,
  isRetryableHorizonError,
  isTimeoutError,
} from "./horizon-resilience";

/** Horizon retry tuning: attempts per call and the exponential backoff schedule. */
const HORIZON_MAX_ATTEMPTS = 3;
const HORIZON_BACKOFF_BASE_MS = 500; // 500ms, 1s, 2s...
const HORIZON_BACKOFF_MAX_MS = 5000;
const HORIZON_DEFAULT_TIMEOUT_MS = 10000;
/**
 * Transport-level timeout for the RPC client (#806). `withTimeout` only stops
 * *waiting* — Promise.race cannot cancel the SDK call, and the SDK's RPC
 * methods take no AbortSignal — so without this the underlying HTTP request
 * kept its connection open until the server answered. Setting the SDK's own
 * request timeout makes it abort the request itself. It equals withTimeout's
 * default, so it never cuts a call short that withTimeout would still allow;
 * calls given a shorter withTimeout budget now hold a connection for at most
 * this long instead of indefinitely.
 */
export const RPC_REQUEST_TIMEOUT_MS = 10000;

/**
 * #187 — a reverting contract call is a deterministic simulation failure:
 * the same inputs against the same on-chain state will fail identically
 * every time, so retrying it like a transient network error just wastes
 * time and buries the real revert reason behind a generic "all attempts
 * failed" message. Thrown instead of a plain Error so callers with retry
 * loops can distinguish "don't bother retrying this" from "try again."
 */
export class SimulationFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimulationFailedError";
  }
}

/**
 * #370 — Stellar RPC returns HTTP 429 when a caller exceeds its rate limit.
 * That error was previously retried with the same short backoff as a
 * transient network/timeout error, which just re-triggers the same 429
 * almost immediately. Detect it (status code or message shape) so it can
 * get a longer backoff instead.
 */
function isRateLimitError(err: unknown): boolean {
  const status = (err as { response?: { status?: number }; status?: number })?.response?.status
    ?? (err as { status?: number })?.status;
  if (status === 429) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /\b429\b|rate limit|too many requests/i.test(message);
}

/**
 * #745 — Stellar transaction memo limit is 28 bytes.
 * Memos exceeding this cause the transaction to be rejected by the network.
 */
const MAX_MEMO_BYTES = 28;

/**
 * #745 — Validate and normalize a transaction memo.
 * Throws BadRequestException if the memo exceeds 28 bytes.
 * Returns undefined for empty/undefined memos.
 */
function validateMemo(memo?: string): string | undefined {
  if (!memo) return undefined;
  const bytes = Buffer.byteLength(memo, "utf8");
  if (bytes > MAX_MEMO_BYTES) {
    throw new BadRequestException(
      `Transaction memo exceeds ${MAX_MEMO_BYTES}-byte limit (got ${bytes} bytes). ` +
        `Shorten the memo to at most ${MAX_MEMO_BYTES} bytes.`,
    );
  }
  return memo;
}

/**
 * StellarService — thin wrapper over the Stellar SDK for Soroban contract calls.
 *
 * Responsibilities:
 *  - Build and submit Soroban transactions to the RPC
 *  - Read contract data (simulate calls)
 *  - Manage the keeper keypair for automated submissions
 */
@Injectable()
export class StellarService {
  private readonly logger = new Logger(StellarService.name);
  private readonly rpc: StellarRpc.Server;
  private readonly horizon: Horizon.Server;
  private readonly network: string;
  // #1048 — loaded lazily so read-only boots (health, migrations) work without the keeper secret.
  private _keeperKeypair?: Keypair;
  // #704 — cache network config at startup to avoid repeated env lookups
  private readonly _networkPassphrase: string;
  private readonly _horizonUrl: string;
  private readonly _rpcUrl: string;

  // #728 — per-account transaction serialization. Concurrent invocations from
  // the same account would race on sequence numbers and fail with
  // TRANSACTION_BAD_SEQ. A simple promise-chain mutex serializes them.
  private readonly accountLocks = new Map<string, Promise<void>>();

  // Fails Horizon calls fast after repeated timeouts instead of letting every
  // request wait out the full retry schedule against an unresponsive node.
  private readonly horizonBreaker = new HorizonCircuitBreaker();

  private async withAccountLock<T>(publicKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.accountLocks.get(publicKey) ?? Promise.resolve();
    let release: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => gate);
    this.accountLocks.set(publicKey, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release!();
      // #1001 — drop the entry once idle so the map does not grow per account.
      if (this.accountLocks.get(publicKey) === tail) {
        this.accountLocks.delete(publicKey);
      }
    }
  }

  constructor(private readonly config: ConfigService) {
    const rpcUrl =
      config.get<string>("STELLAR_RPC_URL") ??
      "https://soroban-testnet.stellar.org";
    this.rpc = new StellarRpc.Server(rpcUrl, { timeout: RPC_REQUEST_TIMEOUT_MS });
    this._rpcUrl = rpcUrl;
    this.network =
      config.get<string>("STELLAR_NETWORK") === "mainnet"
        ? Networks.PUBLIC
        : Networks.TESTNET;
    this._networkPassphrase = this.network;
    // #185 — balances only exist on a Horizon account response, not on the
    // lightweight object `rpc.Server.getAccount()` returns (that's meant for
    // building transactions: sequence number only, no `.balances`). A
    // separate Horizon client is required to fetch real account balances.
    const horizonUrl =
      config.get<string>("HORIZON_URL") ??
      (this.network === Networks.PUBLIC
        ? "https://horizon.stellar.org"
        : "https://horizon-testnet.stellar.org");
    this.horizon = new Horizon.Server(horizonUrl);
    this._horizonUrl = horizonUrl;
  }

  private get keeperKeypair(): Keypair {
    if (!this._keeperKeypair) {
      const secret = this.config.get<string>("KEEPER_SECRET_KEY");
      if (!secret) {
        throw new Error(
          "KEEPER_SECRET_KEY environment variable is required. " +
          "Generate a testnet keypair with: stellar keys generate keeper --network testnet"
        );
      }
      this._keeperKeypair = Keypair.fromSecret(secret);
    }
    return this._keeperKeypair;
  }

  /** Simulate a read-only contract invocation and return the result XDR. */
  async simulateInvoke(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
  ): Promise<StellarRpc.Api.SimulateTransactionResponse> {
    const account = await this.withTimeout(
      this.rpc.getAccount(this.keeperKeypair.publicKey()),
      "getAccount",
    );
    const contract = new Contract(contractId);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.network,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    return this.withTimeout(
      this.rpc.simulateTransaction(tx),
      "simulateTransaction",
    );
  }

  /**
   * Invoke a Soroban contract method as a write operation.
   * Builds the transaction, simulates it, and submits it to the network.
   * Returns the transaction hash on success.
   */
  async invokeContract(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    signerKeypair?: Keypair,
    memo?: string,
  ): Promise<string> {
    // #745 — Validate memo length before building the transaction.
    const validMemo = validateMemo(memo);

    // #1000 — validate with StrKey (checksum + version byte), not just a regex.
    if (!StrKey.isValidContract(contractId)) {
      throw new BadRequestException(
        `Invalid Stellar contract address: ${contractId}`,
      );
    }
    const signer = signerKeypair ?? this.keeperKeypair;
    return this.doInvokeContract(contractId, method, args, signer, validMemo);
  }

  private async doInvokeContract(
    contractId: string,
    method: string,
    args: xdr.ScVal[],
    signer: Keypair,
    validMemo?: string,
  ): Promise<string> {
    const contract = new Contract(contractId);
    const MAX_ATTEMPTS = 3;
    let lastError: Error | null = null;
    let lastSentHash: string | null = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        // #728 — serialize per-account to prevent sequence number conflicts.
        // #811 — the lock covers one attempt (fetch sequence → send → wait for
        // the ledger), not the whole retry sequence: the backoff sleep below
        // runs with the lock released, so other invocations from the same
        // account are not blocked for up to ~30s while this one waits.
        return await this.withAccountLock(signer.publicKey(), async () => {
          // Before retrying, check if the previous send already landed to avoid double-payout.
          const previousHash = lastSentHash;
          if (attempt > 1 && previousHash) {
            try {
              const landedTx = await this.withTimeout(
                this.rpc.getTransaction(previousHash),
                "getTransaction (dedup check)",
              );
              if (landedTx.status === "SUCCESS") {
                this.logger.log(
                  `invokeContract: previous send already landed — returning existing txHash=${previousHash} (attempt ${attempt})`,
                );
                return previousHash;
              }
            } catch {
              // getTransaction failed — proceed to retry the send
            }
          }

          // Re-fetch account on every attempt to get a fresh sequence number;
          // reusing a stale assembled transaction causes TRANSACTION_BAD_SEQ on retry.
          const account = await this.withTimeout(
            this.rpc.getAccount(signer.publicKey()),
            "getAccount",
          );
          let builder = new TransactionBuilder(account, {
            fee: BASE_FEE,
            networkPassphrase: this.network,
          })
            .addOperation(contract.call(method, ...args))
            .setTimeout(30);
          if (validMemo) {
            builder = builder.addMemo(Memo.text(validMemo));
          }
          const tx = builder.build();

          const simResult = await this.withTimeout(
            this.rpc.simulateTransaction(tx),
            "simulateTransaction",
          );
          if (StellarRpc.Api.isSimulationError(simResult)) {
            throw new SimulationFailedError(`Simulation failed: ${simResult.error}`);
          }

          const assembledTx = StellarRpc.assembleTransaction(
            tx,
            simResult,
          ).build();
          assembledTx.sign(signer);

          const sendResult = await this.withTimeout(
            this.rpc.sendTransaction(assembledTx),
            "sendTransaction",
          );
          // Capture hash before checking status so retry dedup can check if an ERROR-status
          // tx actually landed (RPC sometimes reports ERROR on submit but the tx still goes through).
          if (sendResult.hash) {
            lastSentHash = sendResult.hash;
          }
          if (sendResult.status === "ERROR") {
            this.logger.error(`Transaction submission failed: ${this.formatXdr(sendResult.errorResult)}`);
            throw new Error("Transaction submission failed");
          }
          // #183 — TRY_AGAIN_LATER means the RPC node's queue rejected the
          // submission outright: it was never broadcast, so waitForTransaction
          // would just poll for a hash that will never land until its own
          // timeout expires. Fail fast so the retry loop re-sends immediately
          // instead of burning up to 60s per attempt.
          if (sendResult.status === "TRY_AGAIN_LATER") {
            throw new Error(
              `Transaction submission was rejected by the RPC node (TRY_AGAIN_LATER) — not broadcast, retrying.`,
            );
          }
          // Wait for ledger close before returning so callers can trust the hash represents
          // a finalized on-chain state (PENDING → SUCCESS). Throws on FAILED, propagating
          // the failure correctly to callers instead of leaving the DB in a speculative PAID state.
          await this.waitForTransaction(sendResult.hash, 60_000);
          this.logger.log(
            `Contract invoked: ${contractId}.${method} → txHash=${sendResult.hash} (attempt ${attempt})`,
          );
          return sendResult.hash;
        });
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(
          `sendTransaction attempt ${attempt}/${MAX_ATTEMPTS} failed: ${lastError.message}`,
        );
        // #187 — a reverting contract call is deterministic: the same
        // simulation will fail identically on every attempt, so retrying
        // it burns ~4-6s of backoff for nothing and hides the real revert
        // reason behind a generic "all attempts failed" message. Fail
        // fast instead; only genuine network/send errors get retried.
        if (err instanceof SimulationFailedError) {
          throw err;
        }
        if (attempt < MAX_ATTEMPTS) {
          // #370 — a 429 needs longer backoff than a plain timeout/network
          // blip, or the immediate retry just hits the same rate limit again.
          const backoffMs = isRateLimitError(err)
            ? Math.min(5000 * Math.pow(2, attempt - 1), 30000) // 5s, 10s, 20s...
            : Math.min(2000 * Math.pow(2, attempt - 1), 10000); // 2s, 4s, 8s...
          this.logger.warn(`Retrying in ${backoffMs}ms (attempt ${attempt}/${MAX_ATTEMPTS})`);
          await this.sleep(backoffMs);
        }
      }
    }

    throw new Error(
      `All ${MAX_ATTEMPTS} sendTransaction attempts failed. Last error: ${lastError?.message}`,
    );
  }

  /**
   * Validate the format of a Stellar public key using the Stellar SDK.
   * Compares canonical forms (trimmed, uppercase).
   *
   * Deliberate decision regarding muxed (M...) addresses:
   * Muxed accounts are explicitly rejected with 400 Bad Request because
   * ParaShield smart contracts on Soroban and JWT wallet authentication
   * require standard Ed25519 public keys (G...).
   *
   * @param rawAddress The account public key to validate.
   * @param contextLabel Optional field or role name for descriptive error messaging.
   * @returns The canonical public key string.
   */
  validateAccountAddress(rawAddress: unknown, contextLabel = 'account'): string {
    if (typeof rawAddress !== 'string' || !rawAddress.trim()) {
      throw new BadRequestException(`Invalid Stellar ${contextLabel}: address must be a non-empty string`);
    }

    const trimmed = rawAddress.trim();

    // Check if it's a muxed account (M...)
    if (
      trimmed.startsWith('M') ||
      (typeof StrKey.isValidMed25519PublicKey === 'function' && StrKey.isValidMed25519PublicKey(trimmed))
    ) {
      throw new BadRequestException(
        `Muxed accounts (M...) are not supported for ${contextLabel}; a standard Ed25519 public key (G...) is required`,
      );
    }

    const canonical = trimmed.toUpperCase();

    const isValid = typeof StrKey.isValidEd25519PublicKey === 'function'
      ? StrKey.isValidEd25519PublicKey(canonical)
      : /^G[A-Z2-7]{55}$/.test(canonical);

    if (!isValid) {
      throw new BadRequestException(
        `Invalid Stellar ${contextLabel} format: must be a valid 56-character Ed25519 public key (G...)`,
      );
    }

    return canonical;
  }

  /**
   * Validate that a transaction's source account (and all operation-level source fields)
   * match the authenticated user's linked wallet.
   *
   * Security constraints (#687):
   * 1. Identity is taken from trusted authentication context (never unverified params).
   * 2. Key format is validated with the Stellar SDK (malformed is 400).
   * 3. Mismatches and users with no linked wallet return 403 without revealing the linked wallet address.
   * 4. Validates transaction envelope source, fee source, and every operation-level source.
   * 5. Runs before any Horizon/RPC calls, simulation, or signing.
   * 6. Attempted mismatches are logged at warn level (never logging secret keys or signatures).
   */
  validateTransactionSource(
    tx: Transaction | FeeBumpTransaction | any,
    authenticatedWallet?: string,
    options?: { correlationId?: string; method?: string; userId?: string },
  ): void {
    const method = options?.method || 'validateTransactionSource';
    const correlationId = options?.correlationId;
    const userId = options?.userId || authenticatedWallet || 'anonymous';

    // 1. Verify user has a linked wallet in their auth context
    if (!authenticatedWallet || typeof authenticatedWallet !== 'string' || !authenticatedWallet.trim()) {
      this.logger.warn(
        `User without linked wallet attempted transaction in ${method}: user=${userId}${correlationId ? ` corr=${correlationId}` : ''}`,
      );
      throw new ForbiddenException('Forbidden: No linked wallet found for authenticated user');
    }

    const canonicalExpected = this.validateAccountAddress(authenticatedWallet, 'authenticated wallet');

    // 2. Check fee-bump transaction
    if (tx && typeof tx === 'object' && ('feeSource' in tx || 'innerTransaction' in tx)) {
      if (tx.feeSource) {
        const canonicalFeeSource = this.validateAccountAddress(tx.feeSource, 'fee source');
        if (canonicalFeeSource !== canonicalExpected) {
          this.logger.warn(
            `Fee source account mismatch in ${method}: user=${userId} attempted=${tx.feeSource}${correlationId ? ` corr=${correlationId}` : ''}`,
          );
          throw new ForbiddenException('Forbidden: Transaction source account does not match authenticated user');
        }
      }
      if (tx.innerTransaction) {
        this.validateTransactionSource(tx.innerTransaction, authenticatedWallet, options);
        return;
      }
    }

    // 3. Check transaction envelope source
    if (!tx || typeof tx !== 'object' || !tx.source) {
      throw new BadRequestException('Transaction must have a valid source account');
    }

    const canonicalTxSource = this.validateAccountAddress(tx.source, 'transaction source');
    if (canonicalTxSource !== canonicalExpected) {
      this.logger.warn(
        `Transaction source account mismatch in ${method}: user=${userId} attempted=${tx.source}${correlationId ? ` corr=${correlationId}` : ''}`,
      );
      throw new ForbiddenException('Forbidden: Transaction source account does not match authenticated user');
    }

    // 4. Check all operation-level sources
    const operations = Array.isArray(tx.operations) ? tx.operations : [];
    for (const op of operations) {
      if (op && op.source) {
        const canonicalOpSource = this.validateAccountAddress(op.source, 'operation source');
        if (canonicalOpSource !== canonicalExpected) {
          this.logger.warn(
            `Operation source account mismatch in ${method}: user=${userId} attempted=${op.source}${correlationId ? ` corr=${correlationId}` : ''}`,
          );
          throw new ForbiddenException('Forbidden: Operation source account does not match authenticated user');
        }
      }
    }
  }

  /**
   * Simulate a raw transaction, assemble it with the simulation result,
   * sign it with the keeper key, and send it to the network.
   *
   * This is the correct flow for Soroban contract invocations:
   *   simulate → assembleTransaction → sign → sendTransaction
   *
   * Assembling appends resource fees and authorization footprints from
   * the simulation result — without this step the RPC will reject the
   * transaction with TRANSACTION_FAILED or INSUFFICIENT_FEE.
   */
  async simulateAssembleAndSend(
    tx: Transaction,
    authenticatedWallet?: string,
    correlationId?: string,
    signerKeypair?: Keypair,
  ): Promise<StellarRpc.Api.SendTransactionResponse> {
    // If authenticatedWallet is provided, validate source account BEFORE any RPC calls or signing
    if (authenticatedWallet) {
      this.validateTransactionSource(tx, authenticatedWallet, {
        method: 'simulateAssembleAndSend',
        correlationId,
      });
    }

    const simResult = await this.withTimeout(
      this.rpc.simulateTransaction(tx),
      "simulateTransaction",
    );
    if (StellarRpc.Api.isSimulationError(simResult)) {
      throw new SimulationFailedError(`Simulation failed: ${simResult.error}`);
    }

    const assembledTx = StellarRpc.assembleTransaction(tx, simResult).build();
    // #999 — sign with the intended signer when supplied; keeper is the default.
    assembledTx.sign(signerKeypair ?? this.keeperKeypair);

    // #528 — TRY_AGAIN_LATER means the RPC node's queue rejected the
    // submission outright (never broadcast), so the same signed transaction
    // (same sequence number) can safely be sent again, like invokeContract
    // does. Backoff matches invokeContract's non-rate-limit schedule.
    const MAX_SEND_ATTEMPTS = 3;
    let sendResult = await this.withTimeout(
      this.rpc.sendTransaction(assembledTx),
      "sendTransaction",
    );
    for (
      let attempt = 1;
      sendResult.status === "TRY_AGAIN_LATER" && attempt < MAX_SEND_ATTEMPTS;
      attempt++
    ) {
      const backoffMs = Math.min(2000 * Math.pow(2, attempt - 1), 10000);
      this.logger.warn(
        `sendTransaction rejected with TRY_AGAIN_LATER (attempt ${attempt}/${MAX_SEND_ATTEMPTS}) — retrying in ${backoffMs}ms`,
      );
      await this.sleep(backoffMs);
      sendResult = await this.withTimeout(
        this.rpc.sendTransaction(assembledTx),
        "sendTransaction",
      );
    }
    if (sendResult.status === "ERROR") {
      this.logger.error(`Transaction submission failed: ${this.formatXdr(sendResult.errorResult)}`);
      throw new Error("Transaction submission failed");
    }
    // #183 — still TRY_AGAIN_LATER after every attempt: the transaction was
    // never broadcast. This method returns the raw send result to the caller
    // with no waitForTransaction step of its own, so silently treating it like
    // PENDING/DUPLICATE would hand callers a hash that will never confirm as
    // if it were in-flight.
    if (sendResult.status === "TRY_AGAIN_LATER") {
      throw new Error(
        `Transaction submission was rejected by the RPC node (TRY_AGAIN_LATER) after ${MAX_SEND_ATTEMPTS} attempts — not broadcast.`,
      );
    }

    this.logger.log(
      `Transaction sent: txHash=${sendResult.hash} status=${sendResult.status}`,
    );
    return sendResult;
  }

  /**
   * Poll getTransaction until the status is SUCCESS or FAILED.
   * Throws on FAILED or if the timeout is reached.
   *
   * @param txHash  Transaction hash to poll
   * @param timeoutMs  Maximum time to wait in milliseconds (default 60s)
   * @returns The final transaction response with status SUCCESS
   */
  /**
   * Format XDR object or error for diagnostic output.
   * Class instances from the Stellar SDK (like xdr.TransactionResult)
   * lack plain properties, causing JSON.stringify to yield {} and template
   * interpolation to yield [object Object]. This helper extracts base64 XDR or JSON.
   */
  formatXdr(val: unknown): string {
    if (val === null || val === undefined) {
      return '';
    }
    if (typeof val === 'string') {
      return val;
    }
    const toXDR =
      typeof val === 'object' && val !== null && 'toXDR' in val
        ? (val as { toXDR?: (...args: string[]) => unknown }).toXDR
        : undefined;
    if (typeof toXDR === 'function') {
      try {
        const encoded = toXDR('base64');
        if (typeof encoded === 'string') {
          return encoded;
        }
      } catch {
        // fallback
      }
      try {
        const encoded = toXDR();
        if (encoded && typeof encoded === 'object') {
          return (encoded as { toString: (encoding?: string) => string }).toString(
            'base64',
          );
        }
      } catch {
        // fallback
      }
    }
    if (typeof val === 'object') {
      try {
        const json = JSON.stringify(val);
        if (json !== '{}' && json !== '[]') {
          return json;
        }
      } catch {
        // fallback
      }
    }
    return String(val);
  }

  /**
   * Poll getTransaction until the status is SUCCESS or FAILED.
   * Throws on FAILED or if the timeout is reached.
   * Transient RPC/network errors are caught and retried within the remaining timeout budget.
   *
   * @param txHash  Transaction hash to poll
   * @param timeoutMs  Maximum time to wait in milliseconds (default 60s)
   * @returns The final transaction response with status SUCCESS
   */
  async waitForTransaction(
    txHash: string,
    timeoutMs: number = 60000,
  ): Promise<StellarRpc.Api.GetTransactionResponse> {
    const start = Date.now();
    const POLL_INTERVAL_MS = 2000;
    let lastError: Error | null = null;

    while (Date.now() - start < timeoutMs) {
      try {
        const txResult = await this.withTimeout(
          this.rpc.getTransaction(txHash),
          "getTransaction",
        );

        if (txResult.status === "SUCCESS") {
          this.logger.log(`Transaction confirmed: ${txHash}`);
          return txResult;
        }

        // DUPLICATE: the hash is already known to the network, but the
        // transaction may still be PENDING. Keep polling until SUCCESS/FAILED
        // or timeout instead of treating it as confirmed (#1043, refines #848).
        if ((txResult.status as string) === "DUPLICATE") {
          this.logger.log(`Transaction already known (DUPLICATE): ${txHash} — continuing to poll`);
          await this.sleep(POLL_INTERVAL_MS);
          continue;
        }

        if (txResult.status === "FAILED") {
          this.logger.error(
            `Transaction ${txHash} failed on-chain: ${this.formatXdr(txResult.resultXdr) || "unknown error"}`,
          );
          throw new Error(`Transaction ${txHash} failed on-chain`);
        }

        this.logger.log(
          `Transaction ${txHash} status=${txResult.status} — waiting ${POLL_INTERVAL_MS}ms...`,
        );
      } catch (err) {
        if (err instanceof Error && err.message.includes('failed on-chain')) {
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger.warn(
          `waitForTransaction: transient RPC error polling txHash=${txHash}: ${lastError.message}. Retrying...`,
        );
      }

      await this.sleep(POLL_INTERVAL_MS);
    }

    throw new Error(
      `Transaction ${txHash} did not reach SUCCESS within ${timeoutMs}ms${lastError ? `. Last RPC error: ${lastError.message}` : ''}`,
    );
  }

  /** Sleep for the given number of milliseconds. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Wraps a promise with a timeout. Rejects with a 504 Gateway Timeout error
   * if the operation does not complete within the specified time.
   */
  private async withTimeout<T>(
    promise: Promise<T>,
    operation: string,
    timeoutMs: number = RPC_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.logger.warn(`RPC operation timed out after ${timeoutMs}ms: ${operation}`);
        // #1044 — the SDK call can't be aborted; drop its eventual result/rejection
        // so a late failure never surfaces as an unhandled rejection.
        promise.catch(() => undefined);
        reject(
          new HttpException(
            { message: 'RPC operation timed out' },
            HttpStatus.GATEWAY_TIMEOUT,
          ),
        );
      }, timeoutMs);
    });
    try {
      const result = await Promise.race([promise, timeoutPromise]);
      clearTimeout(timer);
      return result;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }

  /**
   * Run a Horizon request with a per-attempt timeout, retrying timeouts and
   * transient failures (network errors, 429, 5xx) with exponential backoff.
   * Deterministic errors (e.g. 404) are rethrown immediately. If every attempt
   * timed out, throws a typed HorizonTimeoutError and counts it toward the
   * Horizon circuit breaker, which fails calls fast while open.
   */
  private async callHorizon<T>(
    operation: string,
    fn: () => Promise<T>,
    timeoutMs: number = HORIZON_DEFAULT_TIMEOUT_MS,
    maxAttempts: number = HORIZON_MAX_ATTEMPTS,
  ): Promise<T> {
    this.horizonBreaker.acquire(operation);
    const attempts = Math.max(1, maxAttempts);
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await this.withTimeout(fn(), `Horizon ${operation}`, timeoutMs);
        this.horizonBreaker.recordResponse();
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRetryableHorizonError(err) || attempt >= attempts) {
          if (isTimeoutError(err)) {
            this.horizonBreaker.recordTimeout();
            throw new HorizonTimeoutError(operation, attempt, timeoutMs);
          }
          this.horizonBreaker.recordResponse();
          throw err;
        }
        const backoffMs = isRateLimitError(err)
          ? Math.min(5000 * Math.pow(2, attempt - 1), 30000)
          : Math.min(HORIZON_BACKOFF_BASE_MS * Math.pow(2, attempt - 1), HORIZON_BACKOFF_MAX_MS);
        this.logger.warn(
          `Horizon ${operation} attempt ${attempt}/${attempts} failed: ${message} — retrying in ${backoffMs}ms`,
        );
        await this.sleep(backoffMs);
      }
    }
  }

  /**
   * Reads an account's native XLM balance from its ledger entry over the RPC.
   * Returns a 7-decimal string like Horizon does, or "0" when the account
   * does not exist.
   */
  private async getNativeBalanceViaRpc(
    publicKey: string,
    timeoutMs?: number,
  ): Promise<string> {
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: Keypair.fromPublicKey(publicKey).xdrAccountId(),
      }),
    );
    const response = await this.withTimeout(
      this.rpc.getLedgerEntries(key),
      "getLedgerEntries",
      timeoutMs,
    );
    const entry = response.entries[0];
    if (!entry) {
      this.logger.warn(`Account not found on network: ${publicKey}`);
      return "0";
    }
    const stroops = entry.val.account().balance().toString().padStart(8, "0");
    const balance = `${stroops.slice(0, -7)}.${stroops.slice(-7)}`;
    this.logger.log(`Account ${publicKey} balance: ${balance} XLM`);
    return balance;
  }

  /**
   * Get the native XLM balance for an account.
   * Used for keeper health checks to ensure the keeper has sufficient funds.
   * @param timeoutMs  Maximum time to wait in milliseconds (default 10s).
   *                   Health checks (#338) pass a much shorter timeout so a
   *                   slow Horizon response doesn't block a load balancer's
   *                   health probe long enough to trigger a pod restart.
   * @param maxAttempts  Horizon attempts before giving up (default 3). Health
   *                   checks pass 1 so retries don't multiply probe latency.
   * @throws HorizonTimeoutError when every Horizon attempt timed out.
   * @throws HorizonUnavailableError when the Horizon circuit is open.
   */
  async getAccountBalance(
    publicKey: string,
    timeoutMs?: number,
    maxAttempts?: number,
  ): Promise<string> {
    // #530 — the account's ledger entry carries its native balance, so ask the
    // RPC first and only fall back to Horizon if the RPC cannot answer.
    try {
      return await this.getNativeBalanceViaRpc(publicKey, timeoutMs);
    } catch (err) {
      this.logger.warn(
        `RPC balance lookup failed for ${publicKey}, falling back to Horizon: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    let account: Awaited<ReturnType<typeof this.horizon.loadAccount>>;
    try {
      account = await this.callHorizon(
        "loadAccount",
        () => this.horizon.loadAccount(publicKey),
        timeoutMs,
        maxAttempts,
      );
    } catch (err) {
      // #515 — horizon.loadAccount throws when the account does not exist on
      // the network (404). Return '0' rather than propagating the error so
      // callers (e.g. health checks) get a safe default instead of a crash.
      const status =
        (err as { response?: { status?: number }; status?: number })?.response
          ?.status ?? (err as { status?: number })?.status;
      if (status === 404) {
        this.logger.warn(`Account not found on network: ${publicKey}`);
        return "0";
      }
      throw err;
    }
    const nativeBalance = account.balances.find(
      (b): b is Horizon.HorizonApi.BalanceLineNative =>
        b.asset_type === "native",
    );
    if (!nativeBalance) {
      this.logger.warn(`No native XLM balance found for account: ${publicKey}`);
      return "0";
    }
    this.logger.log(
      `Account ${publicKey} balance: ${nativeBalance.balance} XLM`,
    );
    return nativeBalance.balance;
  }

  /**
   * #441 — Verify Stellar RPC (Soroban) connectivity by calling getLatestLedger,
   * the lightest available RPC probe (no auth, no on-chain state required).
   * Returns the ledger sequence number and round-trip latency so the health
   * endpoint can surface both reachability and basic responsiveness.
   *
   * @param timeoutMs  Maximum time to wait in milliseconds (default 10s).
   *                   Health checks should pass HEALTH_CHECK_RPC_TIMEOUT_MS
   *                   to keep probe latency bounded.
   */
  async checkRpcConnectivity(timeoutMs?: number): Promise<{ latencyMs: number; ledger: number }> {
    const start = Date.now();
    const result = await this.withTimeout(
      this.rpc.getLatestLedger(),
      'getLatestLedger',
      timeoutMs,
    );
    return {
      latencyMs: Date.now() - start,
      ledger:    result.sequence,
    };
  }

  /**
   * #474 — Verify the Stellar network itself is operational, not just that
   * the RPC node answers. getHealth reports "healthy" only while the node is
   * keeping up with the network (it errors out when ledger ingestion stalls,
   * e.g. during a network halt or a node falling behind), and getNetwork
   * confirms the node is serving the network we sign transactions for — a
   * passphrase mismatch means every submission would be rejected.
   *
   * @param timeoutMs  Maximum time to wait in milliseconds (default 10s).
   */
  async checkNetworkStatus(timeoutMs?: number): Promise<{
    healthy: boolean;
    rpcHealth: string;
    protocolVersion: number;
    passphraseMatches: boolean;
  }> {
    const [health, network] = await Promise.all([
      this.withTimeout(this.rpc.getHealth(), "getHealth", timeoutMs),
      this.withTimeout(this.rpc.getNetwork(), "getNetwork", timeoutMs),
    ]);
    // The SDK types status as the literal "healthy", but nodes that have
    // fallen behind can report otherwise (or reject getHealth outright,
    // which surfaces as a thrown error to the caller).
    const rpcHealth = String(health.status);
    const passphraseMatches = network.passphrase === this.network;
    return {
      healthy:         rpcHealth === "healthy" && passphraseMatches,
      rpcHealth,
      protocolVersion: Number(network.protocolVersion),
      passphraseMatches,
    };
  }

  /** Return the keeper's public key without exposing the mutable Keypair object (#505). */
  get keeperPublicKey(): string {
    return this.keeperKeypair.publicKey();
  }

  /** Return the cached network passphrase (#704). */
  get networkPassphrase(): string {
    return this._networkPassphrase;
  }

  /** Return the cached Horizon URL (#704). */
  get horizonUrl(): string {
    return this._horizonUrl;
  }

  /** Return the cached RPC URL (#704). */
  get rpcUrl(): string {
    return this._rpcUrl;
  }

  get rpcServer(): StellarRpc.Server {
    return this.rpc;
  }
}
