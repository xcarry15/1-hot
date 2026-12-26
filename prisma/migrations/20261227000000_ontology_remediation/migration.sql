-- Ontology remediation: stable skip codes, low-confidence disposition, push block separation,
-- archive marker, review audit and multi-source discovery/occurrence facts.
ALTER TABLE "articles" ADD COLUMN "skipCode" TEXT NOT NULL DEFAULT '';
ALTER TABLE "articles" ADD COLUMN "lowConfidenceReviewStatus" TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE "articles" ADD COLUMN "lowConfidenceReviewedAt" DATETIME;
ALTER TABLE "articles" ADD COLUMN "lowConfidenceReviewedBy" TEXT NOT NULL DEFAULT '';

ALTER TABLE "events" ADD COLUMN "archivedAt" DATETIME;
ALTER TABLE "events" ADD COLUMN "pushBlockedReason" TEXT NOT NULL DEFAULT '';
ALTER TABLE "events" ADD COLUMN "pushBlockedAt" DATETIME;
ALTER TABLE "events" ADD COLUMN "pushBlockedBy" TEXT NOT NULL DEFAULT '';

ALTER TABLE "push_logs" ADD COLUMN "sourceId" TEXT;
ALTER TABLE "push_logs" ADD COLUMN "articleTitle" TEXT NOT NULL DEFAULT '';
ALTER TABLE "push_logs" ADD COLUMN "articleUrl" TEXT NOT NULL DEFAULT '';

CREATE TABLE "article_review_audits" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "articleId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "actor" TEXT NOT NULL DEFAULT 'admin',
  "detail" TEXT NOT NULL DEFAULT '{}',
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "article_review_audits_articleId_createdAt_idx" ON "article_review_audits"("articleId", "createdAt");
CREATE INDEX "article_review_audits_kind_createdAt_idx" ON "article_review_audits"("kind", "createdAt");

CREATE TABLE "article_discoveries" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "articleId" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "article_discoveries_articleId_sourceId_key" ON "article_discoveries"("articleId", "sourceId");
CREATE INDEX "article_discoveries_sourceId_lastSeenAt_idx" ON "article_discoveries"("sourceId", "lastSeenAt");

CREATE TABLE "discarded_item_occurrences" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "sourceId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "detail" TEXT NOT NULL DEFAULT '',
  "winnerArticleId" TEXT,
  "publishedAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "discarded_item_occurrences_url_reason_idx" ON "discarded_item_occurrences"("url", "reason");
CREATE INDEX "discarded_item_occurrences_sourceId_createdAt_idx" ON "discarded_item_occurrences"("sourceId", "createdAt");

-- Legacy skipReason rows: keep Chinese display text and backfill stable codes for business rules.
UPDATE "articles" SET "skipCode" = 'technical_exhausted'
  WHERE "aiStatus" = 'skipped' AND "skipReason" LIKE 'AI 连续失败%';
UPDATE "articles" SET "skipCode" = 'content_short'
  WHERE "aiStatus" = 'skipped' AND "skipReason" LIKE '内容不足%';
UPDATE "articles" SET "skipCode" = 'ad'
  WHERE "aiStatus" = 'skipped' AND "skipReason" = '软文';
UPDATE "articles" SET "skipCode" = 'no_value'
  WHERE "aiStatus" = 'skipped' AND "skipReason" = '无价值';
