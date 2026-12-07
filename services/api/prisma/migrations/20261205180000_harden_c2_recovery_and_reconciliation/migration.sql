-- AlterTable: Add execution lease and operator reconciliation metadata to ActionProposal
ALTER TABLE "ActionProposal"
  ADD COLUMN IF NOT EXISTS "executingStartedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "leaseExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "claimedBy" TEXT,
  ADD COLUMN IF NOT EXISTS "reconciledBy" TEXT,
  ADD COLUMN IF NOT EXISTS "reconciledAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "reconciliationDecision" TEXT,
  ADD COLUMN IF NOT EXISTS "reconciliationNotes" TEXT;

-- CreateIndex: Fast detection of stale EXECUTING proposals whose execution lease expired
CREATE INDEX IF NOT EXISTS "ActionProposal_status_leaseExpiresAt_idx"
  ON "ActionProposal"("status", "leaseExpiresAt");

-- Safely reject pre-existing non-terminal legacy proposals without an attributed human proposer
-- Preserves all historical EXECUTED, FAILED, UNCERTAIN, and REJECTED records untouched.
UPDATE "ActionProposal"
SET
  "status" = 'REJECTED',
  "rejectionReason" = COALESCE(
    NULLIF(TRIM("rejectionReason"), ''),
    'Rejected during C-2 security hardening: legacy proposal lacked attributed human proposer identity'
  ),
  "updatedAt" = NOW()
WHERE "status" IN ('PENDING', 'APPROVED')
  AND ("proposedBy" IS NULL OR TRIM("proposedBy") = '' OR "proposedBy" = 'CHOTU_AI');

-- Move any pre-existing stranded EXECUTING proposals without a lease to UNCERTAIN for operator reconciliation
UPDATE "ActionProposal"
SET
  "status" = 'UNCERTAIN',
  "rejectionReason" = COALESCE(
    NULLIF(TRIM("rejectionReason"), ''),
    'Moved to UNCERTAIN during C-2 crash-recovery hardening: pre-existing EXECUTING proposal had no active execution lease'
  ),
  "updatedAt" = NOW()
WHERE "status" = 'EXECUTING'
  AND "leaseExpiresAt" IS NULL;
