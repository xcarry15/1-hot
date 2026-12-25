-- 只用于判断能否复用同一事务快照的精确指纹，不代替公开门禁。
BEGIN TRANSACTION;
CREATE TABLE "public_feed_version" (
  "id" INTEGER NOT NULL PRIMARY KEY,
  "version" BIGINT NOT NULL DEFAULT 0
);
INSERT INTO public_feed_version (id) VALUES (1);

CREATE TRIGGER feed_event_insert AFTER INSERT ON events
WHEN NEW.publicStatus = 'published'
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

CREATE TRIGGER feed_event_delete AFTER DELETE ON events
WHEN OLD.publicStatus = 'published'
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

CREATE TRIGGER feed_event_update
AFTER UPDATE OF id, status, clusterReviewStatus, publicStatus, representativeArticleId, articleCount, publicSortAt ON events
WHEN OLD.publicStatus = 'published' OR NEW.publicStatus = 'published'
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

-- 外键保证新增的文章和来源不会被已存在的事件引用。恢复时可能延迟外键检查。
CREATE TRIGGER feed_article_insert AFTER INSERT ON articles
WHEN EXISTS (SELECT 1 FROM events WHERE representativeArticleId = NEW.id AND publicStatus = 'published')
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

-- 删除前检查代表关系，避免 ON DELETE SET NULL 之后丢失引用，也不计入采集丢弃。
CREATE TRIGGER feed_article_delete BEFORE DELETE ON articles
WHEN EXISTS (SELECT 1 FROM events WHERE representativeArticleId = OLD.id AND publicStatus = 'published')
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

CREATE TRIGGER feed_article_update
AFTER UPDATE OF id, sourceId, aiStatus, clusterStatus, publicContentUpdatedAt, title, summary, brand ON articles
WHEN EXISTS (SELECT 1 FROM events WHERE representativeArticleId IN (OLD.id, NEW.id) AND publicStatus = 'published')
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

CREATE TRIGGER feed_source_insert AFTER INSERT ON sources
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

CREATE TRIGGER feed_source_delete AFTER DELETE ON sources
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;

CREATE TRIGGER feed_source_update
AFTER UPDATE OF id, name, type, publicEnabled, deletedAt ON sources
BEGIN
  UPDATE public_feed_version SET version = version + 1 WHERE id = 1;
END;
COMMIT;
