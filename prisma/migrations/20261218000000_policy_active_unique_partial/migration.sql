-- Issue #1083: the unconditional unique index on (policyholder, productId, oracleKey)
-- blocks a policyholder from buying another policy for the same product+oracleKey
-- once their previous one reaches a terminal status (EXPIRED/CANCELLED/CLAIMED).
--
-- Replace it with a partial unique index that only applies while the policy is
-- live (ACTIVE/PROCESSING), mirroring the Claim.policyId partial unique index
-- added in 20260727100000_claim_policy_partial_unique_230.

DROP INDEX "Policy_policyholder_productId_oracleKey_key";

CREATE UNIQUE INDEX "Policy_policyholder_productId_oracleKey_active_key"
  ON "Policy"("policyholder", "productId", "oracleKey")
  WHERE "status" IN ('ACTIVE', 'PROCESSING');
