-- Preserve the publicStatus prefix and the separate per-date navigation index.
BEGIN TRANSACTION;
DROP INDEX "events_publicStatus_firstSeenAt_idx";
CREATE INDEX "events_publicStatus_publicSortAt_idx" ON "events"("publicStatus", "publicSortAt");
COMMIT;
