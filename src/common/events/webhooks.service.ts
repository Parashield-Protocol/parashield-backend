import { Injectable, Logger, BadRequestException, OnApplicationShutdown } from '@nestjs/common';
import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { validateWebhookEndpoint, validateWebhookEndpointAtDelivery } from '../webhooks/ssrf.validator';

type WebhookEvent = 'policy.status.change' | 'claim.status.change' | 'policy.oracle_key.change';

// #860 — the public registration shape never carries the signing secret,
// only a masked hint, so it is safe to log, serialize or return to callers.
export interface WebhookRegistration {
  id: string;
  url: string;
  secretMasked?: string;
  events: WebhookEvent[];
  createdAt: Date;
  isActive: boolean;
}

// #860 — internal delivery shape: holds the secret exactly as stored
// (ciphertext when WEBHOOK_SECRET_KEY is set); it is only decrypted at the
// point of signing in deliverWithRetryAttempt.
interface StoredWebhookRegistration extends Omit<WebhookRegistration, 'secretMasked'> {
  storedSecret?: string;
}

export interface WebhookDeliveryResult {
  registrationId: string;
  url: string;
  success: boolean;
  statusCode?: number;
  error?: string;
}

export interface WebhookDeadLetter {
  id: string;
  registrationId: string;
  url: string;
  payload: unknown;
  error: string;
  failedAt: Date;
}

// #437 — Retry configuration for failed webhook deliveries.
// Up to MAX_RETRY_ATTEMPTS additional attempts after the initial failure,
// with exponential backoff starting at RETRY_BASE_DELAY_MS and doubling
// each attempt (1 s → 2 s → 4 s by default).
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 1_000;
const WEBHOOK_TIMEOUT_MS = 8_000;

// #1064 — per-endpoint circuit breaker. After this many consecutive fully-failed
// deliveries an endpoint is paused for the cooldown, so a failing partner is not
// hit by every queued event's retry cycle at once.
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 60_000;

// #606 — AES-256-GCM parameters for encrypting webhook secrets at rest.
// SHA-256 of WEBHOOK_SECRET_KEY always yields the 32-byte key AES-256 requires.
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;

// #624 — Maximum webhook payload size (1 MB). Payloads exceeding this
// limit are rejected before being sent to avoid memory exhaustion on
// the sender and HTTP 413 / connection issues on the receiver.
const MAX_WEBHOOK_PAYLOAD_BYTES = 1_048_576;

// #777 — how long onApplicationShutdown waits for in-flight deliveries to
// finish before giving up. Deliveries are fired without being awaited by
// their callers (so webhook delivery never delays the request), so nothing
// else would otherwise keep them alive past SIGTERM.
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_DEAD_LETTER_MAX_SIZE = 1_000;

@Injectable()
export class WebhooksService implements OnApplicationShutdown {
  // #1064 — consecutive failed deliveries per registration, and when each circuit may close again.
  private readonly endpointFailures = new Map<string, number>();
  private readonly endpointPausedUntil = new Map<string, number>();

  private readonly logger = new Logger(WebhooksService.name);
  private readonly encryptionKey: Buffer | null;
  private readonly inFlightDeliveries = new Set<Promise<unknown>>();
  private readonly deadLetterQueue: WebhookDeadLetter[] = [];
  private readonly deadLetterMaxSize: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    // #606 — Derive a 32-byte key from WEBHOOK_SECRET_KEY when configured.
    // When the env var is absent the service still works; secrets are stored
    // as-is (plain text) and a warning is emitted once at startup.
    const raw = this.config.get<string>('WEBHOOK_SECRET_KEY');
    if (raw) {
      // SHA-256 always yields exactly 32 bytes — matches the AES-256 key size
      // without forcing operators to supply a precise-length value.
      this.encryptionKey = crypto.createHash('sha256').update(raw).digest();
    } else {
      this.logger.warn(
        'WEBHOOK_SECRET_KEY is not set — webhook secrets will be stored as plain text. ' +
        'Set WEBHOOK_SECRET_KEY to enable AES-256-GCM encryption at rest.',
      );
      this.encryptionKey = null;
    }
    const configuredDeadLetterSize = Number(this.config.get<string>('WEBHOOK_DEAD_LETTER_MAX_SIZE'));
    this.deadLetterMaxSize = Number.isSafeInteger(configuredDeadLetterSize) && configuredDeadLetterSize > 0
      ? configuredDeadLetterSize
      : DEFAULT_DEAD_LETTER_MAX_SIZE;
  }

  getDeadLetterDeliveries(): WebhookDeadLetter[] {
    return this.deadLetterQueue.map((entry) => ({ ...entry }));
  }

  private enqueueDeadLetter(registration: StoredWebhookRegistration, payload: unknown, error: Error): void {
    this.deadLetterQueue.push({
      id: crypto.randomUUID(),
      registrationId: registration.id,
      url: registration.url,
      payload,
      error: error.message,
      failedAt: new Date(),
    });
    while (this.deadLetterQueue.length > this.deadLetterMaxSize) this.deadLetterQueue.shift();
    this.logger.warn(`Webhook delivery moved to dead-letter queue: ${registration.id}`);
  }

  /**
   * #606 — Encrypt a webhook signing secret with AES-256-GCM before
   * persisting to the database. Returns a colon-delimited string of
   * hex-encoded iv:authTag:ciphertext so the three components travel
   * together and can be decoded without extra columns.
   * When WEBHOOK_SECRET_KEY is not configured the value is stored unchanged.
   */
  private encryptSecret(secret: string): string {
    if (!this.encryptionKey) return secret;
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(ENCRYPTION_ALGORITHM, this.encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `enc:${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
  }

  /**
   * #606 — Decrypt a secret encrypted by encryptSecret. Handles both
   * encrypted (enc: prefix) and legacy plain-text values so existing rows
   * stored before WEBHOOK_SECRET_KEY was configured remain readable.
   */
  private decryptSecret(stored: string): string {
    if (!this.encryptionKey || !stored.startsWith('enc:')) return stored;
    const parts = stored.split(':');
    if (parts.length !== 4) return stored; // malformed — return as-is
    const [, ivHex, authTagHex, ciphertextHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const ciphertext = Buffer.from(ciphertextHex, 'hex');
    const decipher = crypto.createDecipheriv(ENCRYPTION_ALGORITHM, this.encryptionKey, iv);
    decipher.setAuthTag(authTag);
    return decipher.update(ciphertext).toString('utf8') + decipher.final('utf8');
  }

  // #482 — registrations are persisted via Prisma (previously an in-memory
  // Map) so they survive restarts and are visible to every instance.
  // #606 — signing secrets are encrypted at rest with AES-256-GCM when
  // WEBHOOK_SECRET_KEY is configured.
  async registerWebhook(dto: { url: string; events: WebhookEvent[]; secret?: string }) {
    validateWebhookEndpoint(dto.url);
    const storedSecret = dto.secret ? this.encryptSecret(dto.secret) : dto.secret;
    const registration = await this.prisma.webhookRegistration.create({
      data: { url: dto.url, secret: storedSecret, events: dto.events },
    });
    this.logger.log(`Webhook registered: ${registration.id} → ${dto.url} for events: ${dto.events.join(', ')}`);
    return { id: registration.id, status: 'registered' };
  }

  async unregisterWebhook(id: string) {
    const { count } = await this.prisma.webhookRegistration.updateMany({
      where: { id, isActive: true },
      data: { isActive: false },
    });
    if (count === 0) {
      throw new BadRequestException(`Webhook ${id} not found`);
    }
    this.logger.log(`Webhook unregistered: ${id}`);
    return { id, status: 'unregistered' };
  }

  async getRegistrations(): Promise<WebhookRegistration[]> {
    const rows = await this.loadActiveRegistrations();
    // #782/#860 — expose only the last 4 characters of the secret; the
    // plaintext is decrypted transiently and never leaves this method.
    return rows.map(({ storedSecret, ...rest }) => ({
      ...rest,
      ...(storedSecret ? { secretMasked: `****${this.decryptSecret(storedSecret).slice(-4)}` } : {}),
    }));
  }

  private async loadActiveRegistrations(): Promise<StoredWebhookRegistration[]> {
    const rows = await this.prisma.webhookRegistration.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      url: r.url,
      storedSecret: r.secret ?? undefined,
      events: r.events as WebhookEvent[],
      createdAt: r.createdAt,
      isActive: r.isActive,
    }));
  }

  /**
   * Callers (PolicyService, ClaimsService) fire notifications without
   * awaiting them, so a DB failure loading registrations must be logged
   * here rather than surfacing as an unhandled rejection.
   */
  private async getRegistrationsForEvent(event: WebhookEvent): Promise<StoredWebhookRegistration[]> {
    try {
      return (await this.loadActiveRegistrations()).filter((r) => r.events.includes(event));
    } catch (err) {
      this.logger.error(`Failed to load webhook registrations for ${event}: ${(err as Error).message}`);
      return [];
    }
  }

  async notifyPolicyStatusChange(event: { policyId: string; fromStatus: string; toStatus: string; timestamp: number }): Promise<WebhookDeliveryResult[]> {
    const registrations = await this.getRegistrationsForEvent('policy.status.change');

    const payload = {
      policyId: event.policyId,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      timestamp: event.timestamp,
    };

    const results = await Promise.allSettled(
      registrations.map(async (registration) => {
        try {
          await this.deliverWithRetry(registration, payload);
          return {
            registrationId: registration.id,
            url: registration.url,
            success: true,
          } satisfies WebhookDeliveryResult;
        } catch (err) {
          this.logger.error(
            `All delivery attempts failed for policy webhook ${registration.id} → ${registration.url}: ${(err as Error).message}`,
          );
          this.enqueueDeadLetter(registration, payload, err as Error);
          return {
            registrationId: registration.id,
            url: registration.url,
            success: false,
            error: (err as Error).message,
          } satisfies WebhookDeliveryResult;
        }
      }),
    );

    return results.map((r) => r.status === 'fulfilled' ? r.value : {
      registrationId: 'unknown',
      url: 'unknown',
      success: false,
      error: r.reason?.message ?? 'Unknown error',
    });
  }

  async notifyClaimStatusChange(event: {
    claimId: string;
    fromStatus: string;
    toStatus: string;
    timestamp: number;
    actorId?: string;
    reason?: string | null;
  }): Promise<WebhookDeliveryResult[]> {
    const registrations = await this.getRegistrationsForEvent('claim.status.change');

    const payload = {
      claimId: event.claimId,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      timestamp: event.timestamp,
      actorId: event.actorId ?? 'system',
      reason: event.reason ?? null,
    };

    const results = await Promise.allSettled(
      registrations.map(async (registration) => {
        try {
          await this.deliverWithRetry(registration, payload);
          return {
            registrationId: registration.id,
            url: registration.url,
            success: true,
          } satisfies WebhookDeliveryResult;
        } catch (err) {
          this.logger.error(
            `All delivery attempts failed for claim webhook ${registration.id} → ${registration.url}: ${(err as Error).message}`,
          );
          this.enqueueDeadLetter(registration, payload, err as Error);
          return {
            registrationId: registration.id,
            url: registration.url,
            success: false,
            error: (err as Error).message,
          } satisfies WebhookDeliveryResult;
        }
      }),
    );

    return results.map((r) => r.status === 'fulfilled' ? r.value : {
      registrationId: 'unknown',
      url: 'unknown',
      success: false,
      error: r.reason?.message ?? 'Unknown error',
    });
  }

  async notifyPolicyOracleKeyChange(event: {
    policyId: string;
    oldOracleKey: string;
    newOracleKey: string;
    actor?: string | null;
    timestamp: number;
    correlationId?: string | null;
  }): Promise<WebhookDeliveryResult[]> {
    const registrations = await this.getRegistrationsForEvent('policy.oracle_key.change');

    const payload = {
      policyId: event.policyId,
      oldOracleKey: event.oldOracleKey,
      newOracleKey: event.newOracleKey,
      actor: event.actor ?? null,
      timestamp: event.timestamp,
      correlationId: event.correlationId ?? null,
    };

    const results = await Promise.allSettled(
      registrations.map(async (registration) => {
        try {
          await this.deliverWithRetry(registration, payload);
          return {
            registrationId: registration.id,
            url: registration.url,
            success: true,
          } satisfies WebhookDeliveryResult;
        } catch (err) {
          this.logger.error(
            `All delivery attempts failed for policy oracle key change webhook ${registration.id} → ${registration.url}: ${(err as Error).message}`,
          );
          this.enqueueDeadLetter(registration, payload, err as Error);
          return {
            registrationId: registration.id,
            url: registration.url,
            success: false,
            error: (err as Error).message,
          } satisfies WebhookDeliveryResult;
        }
      }),
    );

    return results.map((r) => r.status === 'fulfilled' ? r.value : {
      registrationId: 'unknown',
      url: 'unknown',
      success: false,
      error: r.reason?.message ?? 'Unknown error',
    });
  }

  /**
   * #437 — Deliver a webhook payload with exponential backoff retries.
   *
   * Attempt sequence (attempt numbers are 0-indexed):
   *   - Attempt 0: immediate
   *   - Attempt 1: wait RETRY_BASE_DELAY_MS  (1 s)
   *   - Attempt 2: wait RETRY_BASE_DELAY_MS * 2  (2 s)
   *   - Attempt 3: wait RETRY_BASE_DELAY_MS * 4  (4 s)
   *
   * #667 — Uses exponential backoff with full jitter to prevent thundering
   * herd when many webhooks fail simultaneously. The delay is randomized
   * between 0 and the exponential ceiling.
   *
   * Throws on the last attempt so callers can log the final failure.
   */
  // #777 — tracks the actual attempt (below) in inFlightDeliveries so
  // onApplicationShutdown can drain it instead of the process exiting with
  // the retry loop's sleep/fetch cycle still running.
  private async deliverWithRetry(registration: StoredWebhookRegistration, payload: unknown): Promise<void> {
    const attempt = this.deliverWithRetryAttempt(registration, payload);
    this.inFlightDeliveries.add(attempt);
    try {
      await attempt;
    } finally {
      this.inFlightDeliveries.delete(attempt);
    }
  }

  private async deliverWithRetryAttempt(registration: StoredWebhookRegistration, payload: unknown): Promise<void> {
    let lastError: Error | undefined;

    // #719 — Serialize and sign the payload once before the retry loop
    // so each retry reuses the cached body and signature instead of
    // re-computing JSON.stringify + HMAC per attempt.
    const payloadStr = JSON.stringify(payload);
    if (Buffer.byteLength(payloadStr, 'utf8') > MAX_WEBHOOK_PAYLOAD_BYTES) {
      throw new Error(
        `Webhook payload exceeds maximum size of ${MAX_WEBHOOK_PAYLOAD_BYTES} bytes`,
      );
    }
    // #606/#860 — decrypt the signing secret only here, at the point of use.
    const secret = registration.storedSecret ? this.decryptSecret(registration.storedSecret) : undefined;
    const signature = secret ? this.signPayloadString(payloadStr, secret) : undefined;

    const pausedUntil = this.endpointPausedUntil.get(registration.id) ?? 0;
    if (Date.now() < pausedUntil) {
      throw new Error(`Webhook ${registration.id} paused after repeated failures; skipping delivery`);
    }

    for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        const exponentialDelay = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
        const delayMs = Math.floor(Math.random() * exponentialDelay);
        this.logger.warn(
          `Retrying webhook ${registration.id} → ${registration.url} ` +
          `(attempt ${attempt}/${MAX_RETRY_ATTEMPTS}, backoff ${delayMs} ms): ${lastError?.message}`,
        );
        await this.sleep(delayMs);
      }

      try {
        await this.deliverWebhook(registration, payloadStr, secret, signature);
        if (attempt > 0) {
          this.logger.log(
            `Webhook ${registration.id} → ${registration.url} succeeded on attempt ${attempt}`,
          );
        }
        this.endpointFailures.delete(registration.id);
        return;
      } catch (err) {
        lastError = err as Error;
      }
    }

    const failures = (this.endpointFailures.get(registration.id) ?? 0) + 1;
    this.endpointFailures.set(registration.id, failures);
    if (failures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.endpointPausedUntil.set(registration.id, Date.now() + CIRCUIT_COOLDOWN_MS);
      this.endpointFailures.delete(registration.id);
      this.logger.warn(`Webhook ${registration.id} paused for ${CIRCUIT_COOLDOWN_MS} ms after ${failures} consecutive failed deliveries`);
    }

    throw lastError!;
  }

  private async deliverWebhook(
    registration: StoredWebhookRegistration,
    payloadStr: string,
    secret?: string,
    signature?: string,
  ): Promise<void> {
    // DNS rebinding protection: re-validate the endpoint at delivery time
    // in case the DNS record has changed since registration.
    await validateWebhookEndpointAtDelivery(registration.url);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (signature) {
      headers['X-Webhook-Signature'] = signature;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);

    let response: Response;
    try {
      // #751 — Disable automatic redirect following to prevent leaking signed payloads
      // to unintended or malicious hosts.
      response = await fetch(registration.url, {
        method: 'POST',
        headers,
        body: payloadStr,
        signal: controller.signal,
        redirect: 'manual',
      });

      // #751 — Handle redirect attempts explicitly and block redirect following.
      const isRedirect =
        (response.status >= 300 && response.status < 400) ||
        response.type === 'opaqueredirect';

      if (isRedirect) {
        const location =
          typeof response.headers?.get === 'function'
            ? response.headers.get('location')
            : (response.headers as unknown as Record<string, string>)?.[
                'location'
              ];

        let targetHostname = 'unknown';
        let isDifferentDomain = false;
        if (location) {
          try {
            const targetUrl = new URL(location, registration.url);
            const originalUrl = new URL(registration.url);
            targetHostname = targetUrl.hostname;
            isDifferentDomain = targetUrl.origin !== originalUrl.origin;
          } catch {
            isDifferentDomain = true;
          }
        }

        if (isDifferentDomain) {
          this.logger.warn(
            `Blocked redirect to different domain for webhook ${registration.id}: ${registration.url} -> ${location ?? 'unknown'}`,
          );
          throw new Error(
            `Webhook redirect to different domain blocked: ${targetHostname}`,
          );
        }

        this.logger.warn(
          `Webhook delivery to ${registration.url} attempted redirect (${response.status}) to ${location ?? 'unknown'}; redirects are disabled to prevent payload leakage`,
        );
        throw new Error(
          `Webhook delivery failed: redirects are not followed (${response.status})`,
        );
      }

      if (!response.ok) {
        throw new Error(`Webhook responded with ${response.status}`);
      }
    } finally {
      clearTimeout(timeout);
    }

    // #613 — Verify response signature if the endpoint provides one.
    if (secret) {
      const responseSignature = response.headers.get('x-webhook-signature-response');
      if (responseSignature) {
        const responseBody = await response.text();
        const expectedSignature = crypto
          .createHmac('sha256', secret)
          .update(responseBody)
          .digest('base64');

        const sigBuf = Buffer.from(responseSignature);
        const expBuf = Buffer.from(expectedSignature);
        if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
          throw new Error('Webhook response signature verification failed');
        }
      }
    }
  }

  // #719 — Sign a pre-serialized payload string (avoids redundant JSON.stringify).
  private signPayloadString(payloadStr: string, secret: string): string {
    return crypto.createHmac('sha256', secret).update(payloadStr).digest('base64');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * #777 — drain in-flight webhook deliveries before the app finishes
   * shutting down, instead of letting SIGTERM abort them mid-request.
   * Bounded by WEBHOOK_SHUTDOWN_DRAIN_TIMEOUT_MS so a stuck delivery can't
   * hang shutdown forever; deliveries still pending at the timeout are
   * logged (with enough detail to replay manually) rather than retried
   * automatically — there's no persistent delivery queue to resume them from.
   */
  async onApplicationShutdown(signal?: string): Promise<void> {
    const pending = this.inFlightDeliveries.size;
    if (pending === 0) return;

    const timeoutMs =
      this.config.get<number>('WEBHOOK_SHUTDOWN_DRAIN_TIMEOUT_MS') ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
    this.logger.log(
      `Draining ${pending} in-flight webhook deliveries (signal: ${signal || 'none'}, timeout: ${timeoutMs}ms)`,
    );

    const drained = await Promise.race([
      Promise.allSettled([...this.inFlightDeliveries]).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);

    if (!drained) {
      this.logger.warn(
        `Shutdown drain timed out with ${this.inFlightDeliveries.size} webhook deliveries still in flight; ` +
        'not retried automatically — check logs above for registration id/url to replay manually.',
      );
    }
  }
}
