-- #1042: structured actor column for audit filtering.
ALTER TABLE "AuditLog" ADD COLUMN "actor" TEXT;
CREATE INDEX "AuditLog_actor_idx" ON "AuditLog"("actor");
