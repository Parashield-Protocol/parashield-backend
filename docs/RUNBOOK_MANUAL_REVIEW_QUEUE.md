# Manual review runbook: unconfirmed claim transactions

## When an item enters review

The claims recovery sweep reports a policy when it has remained in
`PROCESSING` longer than `CLAIMS_STUCK_PROCESSING_MINUTES` (30 minutes by
default) and its processing claim has a `txHash`. The policy and claim are
deliberately left unchanged. Do not retry the payout: the transaction may have
been accepted on-chain and retrying could pay the claim twice.

The worker logs the policy ID, claim ID and transaction hash with the message
`manual review required`. It reports the same policy at most once per day in a
single process.

## Review procedure

1. Search structured logs for `manual review required` and record the policy ID,
   claim ID and `txHash`.
2. Confirm the claim is still `PROCESSING` and the policy is still
   `PROCESSING` in the database. If either status has changed, stop; the item
   has already been resolved.
3. Look up the transaction hash on the configured Stellar network and verify
   the contract, source account, operation and claim ID. Treat an unavailable
   or failed transaction as unconfirmed until independently verified.
4. If the transaction succeeded, reconcile the claim and policy through the
   approved administrative workflow and record the explorer URL and operator
   in the audit log.
5. If the transaction failed or does not exist, obtain maintainer approval
   before marking the claim failed and returning the policy to an eligible
   state. Never edit statuses directly without the corresponding audit entry.

## Safety checks

- Never call the payout contract again while a processing claim has a
  transaction hash.
- Verify the network and contract ID before accepting an explorer result.
- Capture evidence (transaction result, timestamps and operator) for every
  resolution.
- After resolution, confirm the next claims-worker sweep no longer reports
  the policy and that the policy/claim status webhook is emitted only after the
  database transition commits.
