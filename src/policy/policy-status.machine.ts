import { BadRequestException } from '@nestjs/common';

/**
 * PolicyStatus state machine.
 *
 * Defines valid status transitions for an insurance policy.
 * Prevents illegal state changes like re-activating an expired policy
 * or paying out a cancelled policy.
 *
 * Transition graph:
 *   ACTIVE → EXPIRED        (endTime passed without trigger)
 *   ACTIVE → CANCELLED      (policyholder cancels before expiry)
 *   ACTIVE → CLAIMED        (trigger met, payout executed directly)
 *   ACTIVE → PROCESSING     (#164 — atomic claims-processing gate acquired)
 *   PROCESSING → CLAIMED    (#166 — payout completed)
 *   PROCESSING → ACTIVE     (#165 — payout failed, gate released for retry)
 *   All terminal states → (no transitions allowed)
 *
 * Keys mirror the Prisma PolicyStatus enum exactly (#858 — the never-used
 * ERROR state was removed; no code path could ever set it).
 *
 * PROCESSING timeout: a policy is not meant to stay in PROCESSING
 * indefinitely. ClaimsService.recoverStuckProcessingPolicies() (see
 * claims.service.ts) periodically resolves any policy whose PROCESSING
 * status is older than CLAIMS_STUCK_PROCESSING_MINUTES (env var, default
 * 30 — see DEFAULT_STUCK_PROCESSING_MINUTES in claims.service.ts) back to
 * CLAIMED or ACTIVE, per the PROCESSING → CLAIMED / PROCESSING → ACTIVE
 * transitions above.
 */
export const VALID_TRANSITIONS: Record<string, string[]> = {
  ACTIVE:     ['EXPIRED', 'CANCELLED', 'CLAIMED', 'PROCESSING'],
  PROCESSING: ['CLAIMED', 'ACTIVE'],
  EXPIRED:    [],
  CANCELLED:  [],
  CLAIMED:    [],
};

/**
 * Returns true if the transition from `from` to `to` is valid.
 */
export function canTransition(from: string, to: string): boolean {
  const allowed = VALID_TRANSITIONS[from];
  if (!allowed) return false;
  return allowed.includes(to);
}

/**
 * Perform a status transition.
 * Throws BadRequestException if the transition is invalid.
 *
 * @param current - The current status
 * @param next    - The target status
 * @returns       - The new status (same as `next`)
 */
export function transition(current: string, next: string): string {
  if (!canTransition(current, next)) {
    const allowed = VALID_TRANSITIONS[current] ?? [];
    throw new BadRequestException(
      `Invalid policy status transition: ${current} → ${next}. ` +
      `Allowed transitions from ${current}: [${allowed.join(', ') || 'none'}]`,
    );
  }
  return next;
}
