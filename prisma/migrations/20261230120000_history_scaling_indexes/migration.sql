-- 历史文章增长 100 倍的固定工作量链路优化。
-- 目标：日常调度和无待办检查只访问固定新增/活跃窗口，不随冷历史线性扫描；
-- 推送等动态阈值检查仍保持全量语义，通过触发器物化静态代表资格并由索引裁剪。
-- Prisma schema 不表达 partial index/trigger，以下隐藏索引不会被 migrate diff 视为漂移。

-- 1) 仅给已归属 Event 的文章维护 eventId 索引，避免 eventId IS NULL 队列查询误选。
DROP INDEX "articles_eventId_createdAt_idx";
DROP INDEX "articles_eventId_publishedAt_createdAt_idx";
CREATE INDEX "articles_eventId_createdAt_idx" ON "articles"("eventId", "createdAt") WHERE "eventId" IS NOT NULL;
CREATE INDEX "articles_eventId_publishedAt_createdAt_idx" ON "articles"("eventId", "publishedAt", "createdAt") WHERE "eventId" IS NOT NULL;

-- 1b) 去掉被新复合索引覆盖的单列 fetchStatus 索引，并删去无可用查询的旧全量索引。
DROP INDEX "articles_fetchStatus_idx";
DROP INDEX "articles_brand_createdAt_idx";
DROP INDEX "articles_publicStatus_publicContentUpdatedAt_idx";
DROP INDEX "articles_aiStatus_createdAt_idx";

-- 1c) 仅失败重试/非默认状态需要的全量索引改成部分索引，冷历史不再占用索引页。
DROP INDEX "articles_fetchStatus_nextFetchRetryAt_createdAt_idx";
CREATE INDEX "articles_fetch_failed_retry_idx" ON "articles"("nextFetchRetryAt", "createdAt") WHERE "fetchStatus" = 'failed';
DROP INDEX "articles_aiStatus_nextAiRetryAt_createdAt_idx";
-- 部分索引 predicate 必须写成等值才能被 aiStatus='pending'/'failed' 查询命中；
-- IN 列表不会被 SQLite 反向蕴含，强制 INDEXED BY 会 no query solution。
CREATE INDEX "articles_ai_failed_retry_idx" ON "articles"("nextAiRetryAt", "createdAt") WHERE "aiStatus" = 'failed';
CREATE INDEX "articles_ai_pending_retry_idx" ON "articles"("nextAiRetryAt", "createdAt") WHERE "aiStatus" = 'pending';
-- 原 aiStatus+createdAt 全量索引仅服务非 done 的技术/低质量查询，改为只索引 skipped 行。
CREATE INDEX "articles_ai_skipped_idx" ON "articles"("createdAt") WHERE "aiStatus" = 'skipped';

-- 2) 近 7 天发布时间修复按 fetchStatus+createdAt 时间窗索引，不按全历史 fetched 状态扫描；
--    与 ORDER BY createdAt DESC, id DESC 对齐，未 ANALYZE 时也能稳定命中。
CREATE INDEX "articles_fetchStatus_createdAt_id_idx" ON "articles"("fetchStatus", "createdAt", "id");
-- 聚类/推送重复检查的 14 天窗口按日期索引召回，不按 id 顺序扫描全部历史。
CREATE INDEX "articles_publishedAt_createdAt_id_idx" ON "articles"("publishedAt", "createdAt", "id");

-- 3) 待处理 / 空正文重置 / 聚类待办使用仅包含活跃队列的部分索引。
CREATE INDEX "articles_process_pending_idx" ON "articles"("createdAt" DESC) WHERE "fetchStatus" = 'pending';
CREATE INDEX "articles_process_reset_idx" ON "articles"("fetchStatus") WHERE "fetchStatus" = 'fetched' AND "cleanContent" = '' AND "eventId" IS NULL AND "clusterStatus" = 'pending' AND "publicStatus" = 'unpublished';
CREATE INDEX "articles_cluster_queue_idx" ON "articles"("publishedAt", "createdAt") WHERE "fetchStatus" = 'fetched' AND "aiStatus" = 'done' AND "eventId" IS NULL AND ("clusterStatus" = 'pending' OR "clusterStatus" = 'needs_review' OR ("clusterStatus" = 'failed' AND "clusterRetryCount" < 5));

-- 4) 最近自动抓取 Job：只索引 crawl:% 自动任务，按 createdAt 倒序取最新。
CREATE INDEX "jobs_crawl_createdAt_idx" ON "jobs"("createdAt") WHERE "type" = 'full' AND "idempotencyKey" LIKE 'crawl:%';
CREATE INDEX "jobs_active_lease_idx" ON "jobs"("leaseExpiresAt") WHERE "status" IN ('running', 'cancel_requested');

-- 4b) 已推送历史查询仍按 pushedAt 非空范围；把原 pushedAt 索引改为非空部分索引，
-- 避免 pushedAt IS NULL 的推送检查被该索引误选而扫描全部历史未推送事件。
DROP INDEX "events_pushedAt_nextPushRetryAt_idx";
CREATE INDEX "events_pushedAt_nextPushRetryAt_idx" ON "events"("pushedAt") WHERE "pushedAt" IS NOT NULL;

-- 5) 推送代表资格物化列、回填、触发器与推送检查索引。
ALTER TABLE "events" ADD COLUMN "pushRepScore" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "events" ADD COLUMN "pushRepRelevance" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "events" ADD COLUMN "pushRepEligible" BOOLEAN NOT NULL DEFAULT false;

UPDATE "events" SET
  "pushRepScore" = COALESCE((SELECT a."score" FROM "articles" a WHERE a."id" = "events"."representativeArticleId"), 0),
  "pushRepRelevance" = COALESCE((SELECT a."relevance" FROM "articles" a WHERE a."id" = "events"."representativeArticleId"), 0),
  "pushRepEligible" = CASE WHEN EXISTS (
    SELECT 1 FROM "articles" a
    INNER JOIN "sources" s ON s."id" = a."sourceId"
    WHERE a."id" = "events"."representativeArticleId"
      AND a."isAd" = false
      AND a."aiStatus" = 'done'
      AND a."clusterStatus" = 'clustered'
      AND (a."technicalIgnoredAt" IS NULL OR (a."technicalIgnoredStages" <> '' AND a."technicalIgnoredStages" NOT LIKE '%|push|%'))
      AND s."deletedAt" IS NULL
  ) THEN true ELSE false END;

-- 代表资格判定集中在视图；触发器只引用视图，不重复维护同一组资格 SQL。
-- 事件新增/换代表、代表文章关键字段变化、来源软删除时同步；来源软删除时应用层
-- 已把受影响 active Event 的代表清空，本触发器保证其他写入路径的直接更新也一致。
CREATE VIEW "event_push_rep_state" AS
SELECT
  e."id" AS "eventId",
  COALESCE(a."score", 0) AS "score",
  COALESCE(a."relevance", 0) AS "relevance",
  CASE WHEN
    a."id" IS NOT NULL
    AND a."isAd" = 0
    AND a."aiStatus" = 'done'
    AND a."clusterStatus" = 'clustered'
    AND (a."technicalIgnoredAt" IS NULL OR (
      a."technicalIgnoredStages" <> '' AND a."technicalIgnoredStages" NOT LIKE '%|push|%'
    ))
    AND s."id" IS NOT NULL
    AND s."deletedAt" IS NULL
  THEN 1 ELSE 0 END AS "eligible"
FROM "events" e
LEFT JOIN "articles" a ON a."id" = e."representativeArticleId"
LEFT JOIN "sources" s ON s."id" = a."sourceId";

CREATE TRIGGER "events_push_rep_sync_insert" AFTER INSERT ON "events"
BEGIN
  UPDATE "events"
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible") = (
    SELECT "score", "relevance", "eligible"
    FROM "event_push_rep_state"
    WHERE "eventId" = NEW."id"
  )
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER "events_push_rep_sync_update"
AFTER UPDATE OF "representativeArticleId" ON "events"
WHEN OLD."representativeArticleId" IS NOT NEW."representativeArticleId"
BEGIN
  UPDATE "events"
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible") = (
    SELECT "score", "relevance", "eligible"
    FROM "event_push_rep_state"
    WHERE "eventId" = NEW."id"
  )
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER "articles_push_rep_sync_update"
AFTER UPDATE OF "id", "score", "relevance", "isAd", "aiStatus", "clusterStatus", "sourceId", "technicalIgnoredAt", "technicalIgnoredStages"
ON "articles"
WHEN OLD."id" IS NOT NEW."id"
  OR OLD."score" IS NOT NEW."score"
  OR OLD."relevance" IS NOT NEW."relevance"
  OR OLD."isAd" IS NOT NEW."isAd"
  OR OLD."aiStatus" IS NOT NEW."aiStatus"
  OR OLD."clusterStatus" IS NOT NEW."clusterStatus"
  OR OLD."sourceId" IS NOT NEW."sourceId"
  OR OLD."technicalIgnoredAt" IS NOT NEW."technicalIgnoredAt"
  OR OLD."technicalIgnoredStages" IS NOT NEW."technicalIgnoredStages"
BEGIN
  UPDATE "events"
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible") = (
    SELECT "score", "relevance", "eligible"
    FROM "event_push_rep_state"
    WHERE "eventId" = "events"."id"
  )
  WHERE "representativeArticleId" = NEW."id";
END;

CREATE TRIGGER "articles_push_rep_sync_delete" BEFORE DELETE ON "articles"
BEGIN
  UPDATE "events"
  SET "pushRepScore" = 0, "pushRepRelevance" = 0, "pushRepEligible" = 0
  WHERE "representativeArticleId" = OLD."id";
END;

CREATE TRIGGER "sources_push_rep_sync_update"
AFTER UPDATE OF "deletedAt" ON "sources"
WHEN OLD."deletedAt" IS NOT NEW."deletedAt"
BEGIN
  UPDATE "events"
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible") = (
    SELECT "score", "relevance", "eligible"
    FROM "event_push_rep_state"
    WHERE "eventId" = "events"."id"
  )
  WHERE "representativeArticleId" IN (
    SELECT "id" FROM "articles" WHERE "sourceId" = NEW."id"
  );
END;

CREATE INDEX "events_push_queue_idx" ON "events"(
  "pushedAt", "status", "clusterReviewStatus", "pushBlockedReason", "pushRepEligible", "pushRepScore", "pushRepRelevance"
) WHERE "pushedAt" IS NULL AND "status" = 'active' AND "clusterReviewStatus" = 'confirmed'
  AND "pushBlockedReason" = '' AND "pushRepEligible" = 1;
CREATE INDEX "events_mergedIntoId_idx" ON "events"("mergedIntoId") WHERE "mergedIntoId" IS NOT NULL;
CREATE INDEX "push_deliveries_succeeded_sentAt_idx" ON "push_deliveries"("sentAt") WHERE "status" = 'succeeded';
