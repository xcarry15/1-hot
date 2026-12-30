-- 选址价值影子评估：文章保存可解释评估，Event 物化代表评估结果供后续显式启用时安全检索。
-- 默认不改写现有评分/推送路径；人工规则 recommend 与严格自动规则 autoRecommend 默认 false，不会触发历史洪泛。

ALTER TABLE "articles" ADD COLUMN "siteValueScore" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "articles" ADD COLUMN "siteValueRecommend" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "articles" ADD COLUMN "siteValueAutoRecommend" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "articles" ADD COLUMN "siteValueAssessment" TEXT NOT NULL DEFAULT '';
ALTER TABLE "articles" ADD COLUMN "siteValueVersion" TEXT NOT NULL DEFAULT '';

ALTER TABLE "events" ADD COLUMN "siteValueRecommend" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "events" ADD COLUMN "siteValueAutoRecommend" BOOLEAN NOT NULL DEFAULT false;

DROP TRIGGER "events_push_rep_sync_insert";
DROP TRIGGER "events_push_rep_sync_update";
DROP TRIGGER "articles_push_rep_sync_update";
DROP TRIGGER "articles_push_rep_sync_delete";
DROP TRIGGER "sources_push_rep_sync_update";
DROP VIEW "event_push_rep_state";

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
  THEN 1 ELSE 0 END AS "eligible",
  CASE WHEN COALESCE(a."siteValueRecommend", 0) <> 0 THEN 1 ELSE 0 END AS "siteValueRecommend",
  CASE WHEN COALESCE(a."siteValueAutoRecommend", 0) <> 0 THEN 1 ELSE 0 END AS "siteValueAutoRecommend"
FROM "events" e
LEFT JOIN "articles" a ON a."id" = e."representativeArticleId"
LEFT JOIN "sources" s ON s."id" = a."sourceId";

CREATE TRIGGER "events_push_rep_sync_insert" AFTER INSERT ON "events"
BEGIN
  UPDATE "events"
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible", "siteValueRecommend", "siteValueAutoRecommend") = (
    SELECT "score", "relevance", "eligible", "siteValueRecommend", "siteValueAutoRecommend"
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
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible", "siteValueRecommend", "siteValueAutoRecommend") = (
    SELECT "score", "relevance", "eligible", "siteValueRecommend", "siteValueAutoRecommend"
    FROM "event_push_rep_state"
    WHERE "eventId" = NEW."id"
  )
  WHERE "id" = NEW."id";
END;

CREATE TRIGGER "articles_push_rep_sync_update"
AFTER UPDATE OF "id", "score", "relevance", "isAd", "aiStatus", "clusterStatus", "sourceId", "technicalIgnoredAt", "technicalIgnoredStages", "siteValueScore", "siteValueRecommend", "siteValueAutoRecommend"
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
  OR OLD."siteValueScore" IS NOT NEW."siteValueScore"
  OR OLD."siteValueRecommend" IS NOT NEW."siteValueRecommend"
  OR OLD."siteValueAutoRecommend" IS NOT NEW."siteValueAutoRecommend"
BEGIN
  UPDATE "events"
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible", "siteValueRecommend", "siteValueAutoRecommend") = (
    SELECT "score", "relevance", "eligible", "siteValueRecommend", "siteValueAutoRecommend"
    FROM "event_push_rep_state"
    WHERE "eventId" = "events"."id"
  )
  WHERE "representativeArticleId" = NEW."id";
END;

CREATE TRIGGER "articles_push_rep_sync_delete" BEFORE DELETE ON "articles"
BEGIN
  UPDATE "events"
  SET "pushRepScore" = 0, "pushRepRelevance" = 0, "pushRepEligible" = 0, "siteValueRecommend" = 0, "siteValueAutoRecommend" = 0
  WHERE "representativeArticleId" = OLD."id";
END;

CREATE TRIGGER "sources_push_rep_sync_update"
AFTER UPDATE OF "deletedAt" ON "sources"
WHEN OLD."deletedAt" IS NOT NEW."deletedAt"
BEGIN
  UPDATE "events"
  SET ("pushRepScore", "pushRepRelevance", "pushRepEligible", "siteValueRecommend", "siteValueAutoRecommend") = (
    SELECT "score", "relevance", "eligible", "siteValueRecommend", "siteValueAutoRecommend"
    FROM "event_push_rep_state"
    WHERE "eventId" = "events"."id"
  )
  WHERE "representativeArticleId" IN (
    SELECT "id" FROM "articles" WHERE "sourceId" = NEW."id"
  );
END;

-- 仅显式启用后的新推荐事件进入窄部分索引；历史数据默认 false，不占索引页。
CREATE INDEX "events_site_value_queue_idx" ON "events"("publicPublishedAt", "createdAt")
WHERE "pushedAt" IS NULL
  AND "status" = 'active'
  AND "clusterReviewStatus" = 'confirmed'
  AND "pushBlockedReason" = ''
  AND "pushRepEligible" = 1
  AND "siteValueRecommend" = 1
  AND "siteValueAutoRecommend" = 1
  AND "publicPublishedAt" IS NOT NULL;
