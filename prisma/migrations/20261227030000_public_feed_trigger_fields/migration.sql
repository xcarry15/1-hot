-- 公开列表/详情/排序依赖的展示字段变更必须递增公开指纹，避免缓存与 SQL 口径漂移。
DROP TRIGGER IF EXISTS feed_event_update;
CREATE TRIGGER feed_event_update
AFTER UPDATE OF id, status, clusterReviewStatus, publicStatus, publicPublishedAt, publicRevokedAt,
  publicDateKey, publicSortAt, representativeArticleId, representativeManual, articleCount, firstSeenAt, lastSeenAt
ON events
WHEN OLD.publicStatus = 'published' OR NEW.publicStatus = 'published'
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

DROP TRIGGER IF EXISTS feed_article_update;
CREATE TRIGGER feed_article_update
AFTER UPDATE OF id, sourceId, aiStatus, clusterStatus, publicContentUpdatedAt, title, summary, brand,
  score, relevance, category, originalSource, url, publishedAt, keyPoints, cleanContent,
  publicOverride, publicStatus, publicPublishedAt, publicRevokedAt, publicPublicationReason, isAd
ON articles
WHEN EXISTS (SELECT 1 FROM events WHERE representativeArticleId IN (OLD.id, NEW.id) AND publicStatus = 'published')
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

DROP TRIGGER IF EXISTS feed_source_update;
CREATE TRIGGER feed_source_update
AFTER UPDATE OF id, name, type, enabled, publicEnabled, deletedAt
ON sources
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;
