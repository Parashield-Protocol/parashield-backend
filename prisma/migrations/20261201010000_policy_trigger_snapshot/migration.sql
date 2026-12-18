-- #1052: snapshot the product trigger rules on the policy at purchase time.
ALTER TABLE "Policy" ADD COLUMN "triggerThreshold" DECIMAL(20,7);
ALTER TABLE "Policy" ADD COLUMN "triggerComparison" TEXT;
