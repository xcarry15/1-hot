import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/db');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'hot-history-scaling-'));
const databaseUrl = `file:${path.join(temporaryDirectory, 'scaling.db')}`;
let db: PrismaClient;
let resolveRecentPushedEventIds: typeof import('@/lib/event-clustering-service').resolveRecentPushedEventIds;
let findRecentPushedEventDuplicate: typeof import('@/lib/event-clustering-service').findRecentPushedEventDuplicate;
let clusterArticle: typeof import('@/lib/event-clustering-service').clusterArticle;
let pushableWhere: typeof import('@/lib/push/policy').pushableWhere;
let countPushableEvents: typeof import('@/lib/push/policy').countPushableEvents;
let hasDuePushableEvent: typeof import('@/lib/push/policy').hasDuePushableEvent;
let findPushableEventBatch: typeof import('@/lib/push/policy').findPushableEventBatch;

beforeAll(async () => {
  writeFileSync(path.join(temporaryDirectory, 'scaling.db'), '');
  execFileSync(process.execPath, [path.join(PROJECT_ROOT, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    timeout: 60_000,
  });
  vi.stubEnv('DATABASE_URL', databaseUrl);
  ({ db } = await import('@/lib/db'));
  ({ resolveRecentPushedEventIds, findRecentPushedEventDuplicate, clusterArticle } = await import('@/lib/event-clustering-service'));
  ({ pushableWhere, countPushableEvents, hasDuePushableEvent, findPushableEventBatch } = await import('@/lib/push/policy'));
}, 90_000);

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.pushDelivery.deleteMany();
  await db.pushTarget.deleteMany();
  await db.event.updateMany({ data: { representativeArticleId: null, mergedIntoId: null } });
  await db.article.deleteMany();
  await db.event.deleteMany();
  await db.source.deleteMany();
});

async function createEvent(id: string, overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return db.event.create({
    data: { id, firstSeenAt: now, lastSeenAt: now, updatedAt: now, ...overrides },
  });
}

describe('历史规模架构边界（真实 SQLite）', () => {
  it('推送代表资格物化字段随事件、文章分数/技术忽略、来源删除同步', async () => {
    const now = new Date();
    await db.source.create({ data: { id: 's1', name: '来源', url: 'https://example.com' } });
    await db.article.create({
      data: {
        id: 'a1', sourceId: 's1', url: 'https://example.com/a1', title: '文章',
        aiStatus: 'done', clusterStatus: 'clustered', score: 80, relevance: 80, isAd: false,
      },
    });
    await db.event.create({
      data: { id: 'e1', representativeArticleId: 'a1', firstSeenAt: now, lastSeenAt: now },
    });
    const read = () => db.event.findUniqueOrThrow({
      where: { id: 'e1' },
      select: { pushRepEligible: true, pushRepScore: true, pushRepRelevance: true },
    });
    expect(await read()).toEqual({ pushRepEligible: true, pushRepScore: 80, pushRepRelevance: 80 });
    expect(await db.event.count({ where: pushableWhere({ pushMode: 'realtime', minScore: 75, minRelevance: 70 }) })).toBe(1);

    await db.article.update({ where: { id: 'a1' }, data: { score: 40, relevance: 60 } });
    expect(await read()).toEqual({ pushRepEligible: true, pushRepScore: 40, pushRepRelevance: 60 });
    expect(await db.event.count({ where: pushableWhere({ pushMode: 'realtime', minScore: 75, minRelevance: 70 }) })).toBe(0);

    await db.article.update({ where: { id: 'a1' }, data: { score: 90, relevance: 90, technicalIgnoredAt: now, technicalIgnoredStages: '|push|' } });
    expect((await read()).pushRepEligible).toBe(false);
    expect(await db.event.count({ where: pushableWhere({ pushMode: 'realtime', minScore: 75, minRelevance: 70 }) })).toBe(0);

    await db.article.update({ where: { id: 'a1' }, data: { technicalIgnoredAt: null, technicalIgnoredStages: '' } });
    expect(await read()).toEqual({ pushRepEligible: true, pushRepScore: 90, pushRepRelevance: 90 });
    expect(await db.event.count({ where: pushableWhere({ pushMode: 'realtime', minScore: 75, minRelevance: 70 }) })).toBe(1);

    const settings = { pushMode: 'realtime' as const, minScore: 75, minRelevance: 70 };
    expect(await countPushableEvents(settings)).toBe(1);
    expect(await hasDuePushableEvent(settings)).toBe(true);
    expect((await findPushableEventBatch(settings)).map((row) => row.id)).toEqual(['e1']);

    await db.source.update({ where: { id: 's1' }, data: { deletedAt: now } });
    expect((await read()).pushRepEligible).toBe(false);
    expect(await db.event.count({ where: pushableWhere(settings) })).toBe(0);
    expect(await countPushableEvents(settings)).toBe(0);
    expect(await hasDuePushableEvent(settings)).toBe(false);
    expect(await findPushableEventBatch(settings)).toEqual([]);
  });

  it('近期推送候选解析覆盖直接推送、成功投递与 3 层合并血缘，并排除 4 层之外和过期事件', async () => {
    const now = new Date();
    const cutoff = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    const recent = new Date(now.getTime() - 60_000);
    const old = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    await createEvent('anc0');
    await createEvent('anc1', { mergedIntoId: 'anc0' });
    await createEvent('anc2', { mergedIntoId: 'anc1' });
    await createEvent('anc3', { mergedIntoId: 'anc2' });
    await createEvent('seed', { mergedIntoId: 'anc3', pushedAt: recent });
    await createEvent('delivery-seed');
    await createEvent('old-pushed', { pushedAt: old });
    await db.pushTarget.create({ data: { id: 't1', name: '目标', urlHash: 'hash-t1' } });
    await db.pushDelivery.create({
      data: { id: 'd1', eventId: 'delivery-seed', targetId: 't1', status: 'succeeded', sentAt: recent },
    });

    const ids = await resolveRecentPushedEventIds(cutoff, 'seed');
    expect(new Set(ids)).toEqual(new Set(['anc1', 'anc2', 'anc3', 'delivery-seed']));
  });

  it('近期已推送的同正文 Event 可通过新候选解析路径被识别为重复', async () => {
    const now = new Date();
    await db.source.create({ data: { id: 's1', name: '来源', url: 'https://example.com' } });
    await db.article.create({
      data: {
        id: 'old-a', sourceId: 's1', url: 'https://example.com/old', title: '旧稿标题',
        cleanContent: '相同正文内容', contentHash: 'same-hash', eventKey: '',
        aiStatus: 'done', clusterStatus: 'clustered', fetchStatus: 'fetched', score: 80, relevance: 80,
        publishedAt: now, createdAt: now,
      },
    });
    await createEvent('old-e', { representativeArticleId: 'old-a', pushedAt: now, articleCount: 1 });
    await db.article.update({ where: { id: 'old-a' }, data: { eventId: 'old-e' } });
    await db.article.create({
      data: {
        id: 'new-a', sourceId: 's1', url: 'https://example.com/new', title: '新稿标题',
        cleanContent: '相同正文内容', contentHash: 'same-hash', eventKey: '',
        aiStatus: 'done', clusterStatus: 'clustered', fetchStatus: 'fetched', score: 80, relevance: 80,
        publishedAt: now, createdAt: now,
      },
    });
    await createEvent('new-e', { representativeArticleId: 'new-a', articleCount: 1 });
    await db.article.update({ where: { id: 'new-a' }, data: { eventId: 'new-e' } });

    await expect(findRecentPushedEventDuplicate('new-a', 'new-e')).resolves.toMatchObject({
      eventId: 'old-e',
      evidence: { fingerprintMatch: true },
    });
  });

  it('真实 SQLite 跨 500 篇时间窗按 (publishedAt, createdAt, id) 稳定分页并保留匹配结果', async () => {
    const now = new Date();
    const sameCreatedAt = new Date(now.getTime() - 2 * 3_600_000);
    const title = '固定标题跨页匹配测试唯一标题ABC';
    await db.source.create({ data: { id: 's1', name: '来源', url: 'https://example.com' } });
    await createEvent('big-e', {
      representativeArticleId: null,
      firstSeenAt: new Date(now.getTime() - 3_600_000),
      lastSeenAt: now,
      articleCount: 502,
    });
    await db.article.createMany({
      data: Array.from({ length: 500 }, (_, index) => ({
        id: `f-${String(index).padStart(3, '0')}`,
        sourceId: 's1', url: `https://example.com/f/${index}`,
        title: `无${index}`, cleanContent: '填充正文', contentHash: `f-hash-${index}`,
        eventId: 'big-e', aiStatus: 'done', clusterStatus: 'clustered', fetchStatus: 'fetched',
        publishedAt: null, createdAt: sameCreatedAt,
      })),
    });
    await db.article.create({
      data: {
        id: 'z-match', sourceId: 's1', url: 'https://example.com/z-match',
        title, cleanContent: '匹配正文', contentHash: 'match-hash',
        eventId: 'big-e', aiStatus: 'done', clusterStatus: 'clustered', fetchStatus: 'fetched',
        publishedAt: new Date(now.getTime() + 1000), createdAt: sameCreatedAt,
      },
    });
    await db.event.update({ where: { id: 'big-e' }, data: { representativeArticleId: 'z-match' } });
    await db.article.create({
      data: {
        id: 'new-cross-page', sourceId: 's1', url: 'https://example.com/new-cross-page',
        title, cleanContent: '新稿正文', contentHash: 'new-cross-hash',
        aiStatus: 'done', clusterStatus: 'pending', fetchStatus: 'fetched',
        publishedAt: now, createdAt: now,
      },
    });

    await expect(clusterArticle('new-cross-page')).resolves.toEqual({ eventId: 'big-e', action: 'attach' });
    expect(await db.article.findUniqueOrThrow({ where: { id: 'new-cross-page' }, select: { eventId: true } }))
      .toEqual({ eventId: 'big-e' });
  }, 30_000);

  it('真实 Prisma 参数化计划在未 ANALYZE 与 ANALYZE 后都命中目标索引', async () => {
    const nowMs = Date.now();
    const historyCount = 2000;
    const oldMs = nowMs - 200 * 86_400_000;
    await db.source.create({ data: { id: 's1', name: '来源', url: 'https://example.com' } });
    await db.$executeRawUnsafe(
      `WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < ?),
       hist AS (SELECT x, printf('h-a-%05d', x) AS aid, printf('h-e-%05d', x) AS eid, ? - x * 600000 AS ts FROM seq)
       INSERT INTO articles (id,sourceId,url,title,rawContent,cleanContent,contentHash,clusterStatus,eventId,fetchStatus,relevance,score,aiStatus,publishedAt,createdAt,updatedAt,technicalIgnoredStages)
       SELECT aid,'s1','https://example.com/'||aid,'历史'||x,'<article>历史</article>','历史正文','hash-'||aid,'clustered',NULL,'fetched',80,
         CASE WHEN x % 20 = 0 THEN 20 ELSE 90 END,'done',ts,ts,ts,'' FROM hist`,
      historyCount - 1, oldMs,
    );
    await db.$executeRawUnsafe(
      `INSERT INTO events (id,status,clusterReviewStatus,representativeArticleId,firstSeenAt,lastSeenAt,articleCount,publicStatus,pushedAt,createdAt,updatedAt)
       SELECT printf('h-e-%05d', x), 'active', 'confirmed', printf('h-a-%05d', x), ? - x * 600000, ? - x * 600000, 1, 'published',
         CASE WHEN x % 20 = 0 THEN NULL ELSE ? - x * 600000 END, ? - x * 600000, ? - x * 600000
       FROM (WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < ?) SELECT x FROM seq)`,
      oldMs, oldMs, oldMs, oldMs, oldMs, historyCount - 1,
    );
    await db.$executeRawUnsafe(
      `UPDATE articles SET eventId = (SELECT id FROM events WHERE representativeArticleId = articles.id)
       WHERE id LIKE 'h-a-%'`,
    );
    // 清掉可能从其他测试遗留的统计，验证未 ANALYZE 场景。
    const statTable = await db.$queryRawUnsafe<Array<{ name: string }>>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_stat1'`,
    );
    if (statTable.length > 0) await db.$executeRawUnsafe('DELETE FROM sqlite_stat1');

    const repairSql = `SELECT articles.id, articles.title, articles.publishedAt, articles.createdAt, articles.eventId
      FROM articles INDEXED BY articles_fetchStatus_createdAt_id_idx
      LEFT JOIN sources AS j0 ON j0.id = articles.sourceId
      WHERE j0.deletedAt IS NULL AND j0.id IS NOT NULL AND articles.fetchStatus = ? AND articles.rawContent <> ? AND articles.createdAt >= ?
      ORDER BY articles.createdAt DESC, articles.id DESC LIMIT ?`;
    const repairParams = ['fetched', '', nowMs - 7 * 86_400_000, 20];
    const pushSql = `SELECT events.id FROM events INDEXED BY events_push_queue_idx
      LEFT JOIN articles AS j0 ON j0.id = events.representativeArticleId
      LEFT JOIN sources AS j1 ON j1.id = j0.sourceId
      WHERE events.pushedAt IS NULL AND events.pushBlockedReason = '' AND events.pushRetryCount < ?
        AND events.status = 'active' AND events.clusterReviewStatus = 'confirmed'
        AND events.pushRepEligible = 1 AND events.pushRepScore >= ? AND events.pushRepRelevance >= ?
        AND j0.score >= ? AND j0.relevance >= ? AND j0.isAd = 0 AND j0.aiStatus = 'done' AND j0.clusterStatus = 'clustered'
        AND (j0.technicalIgnoredAt IS NULL OR (j0.technicalIgnoredStages <> '' AND NOT j0.technicalIgnoredStages LIKE '%|push|%'))
        AND j1.id IS NOT NULL AND j1.deletedAt IS NULL AND j0.id IS NOT NULL
        AND (events.nextPushRetryAt IS NULL OR events.nextPushRetryAt <= ?) LIMIT ? OFFSET ?`;
    const pushParams = [5, 75, 70, 75, 70, nowMs, 1, 0];
    const sitePushSql = `SELECT events.id FROM events INDEXED BY events_site_value_queue_idx
      LEFT JOIN articles AS j0 ON j0.id = events.representativeArticleId
      LEFT JOIN sources AS j1 ON j1.id = j0.sourceId
      WHERE events.pushedAt IS NULL AND events.pushBlockedReason = '' AND events.pushRetryCount < ?
        AND events.status = 'active' AND events.clusterReviewStatus = 'confirmed'
        AND events.publicStatus = 'published' AND events.publicPublishedAt IS NOT NULL
        AND events.publicPublishedAt >= ? AND events.createdAt >= ?
        AND events.pushRepEligible = 1 AND events.siteValueRecommend = 1 AND events.siteValueAutoRecommend = 1
        AND j0.id IS NOT NULL AND j0.publicStatus = 'published' AND j0.relevance >= ?
        AND j0.isAd = 0 AND (j0.adProbability IS NULL OR j0.adProbability < 50)
        AND j0.aiStatus = 'done' AND j0.clusterStatus = 'clustered'
        AND j0.aiConfidence IS NOT NULL AND j0.aiConfidence >= ?
        AND j0.siteValueRecommend = 1 AND j0.siteValueAutoRecommend = 1 AND j0.siteValueVersion = ?
        AND (j0.technicalIgnoredAt IS NULL OR (j0.technicalIgnoredStages <> '' AND NOT j0.technicalIgnoredStages LIKE '%|push|%'))
        AND j1.id IS NOT NULL AND j1.publicEnabled = 1 AND j1.deletedAt IS NULL
        AND (events.nextPushRetryAt IS NULL OR events.nextPushRetryAt <= ?) LIMIT ? OFFSET ?`;
    const sitePushParams = [5, nowMs - 14 * 86_400_000, nowMs - 14 * 86_400_000, 70, 70, 'site-value-v4', nowMs, 1, 0];
    const titleNullSql = `SELECT articles.id, articles.title, articles.createdAt
      FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx
      WHERE articles.id <> ? AND articles.aiStatus = ? AND articles.clusterStatus IN (?,?) AND articles.eventId IS NOT NULL
        AND articles.publishedAt IS NULL AND articles.createdAt >= ? AND articles.createdAt <= ?
      ORDER BY articles.createdAt ASC, articles.id ASC LIMIT ?`;
    const titleNullParams = ['new', 'done', 'clustered', 'needs_review', nowMs - 14 * 86_400_000, nowMs + 14 * 86_400_000, 500];
    const titleNonNullSql = `SELECT articles.id, articles.title, articles.publishedAt, articles.createdAt
      FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx
      WHERE articles.id <> ? AND articles.aiStatus = ? AND articles.clusterStatus IN (?,?) AND articles.eventId IS NOT NULL
        AND articles.publishedAt IS NOT NULL AND articles.publishedAt >= ? AND articles.publishedAt <= ?
      ORDER BY articles.publishedAt ASC, articles.createdAt ASC, articles.id ASC LIMIT ?`;
    const titleNonNullParams = ['new', 'done', 'clustered', 'needs_review', nowMs - 14 * 86_400_000, nowMs + 14 * 86_400_000, 500];
    const titleNullCursorSql = `${titleNullSql.replace(/\n\s*ORDER BY[\s\S]*$/, '')}
      AND (articles.createdAt > ? OR (articles.createdAt = ? AND articles.id > ?))
      ORDER BY articles.createdAt ASC, articles.id ASC LIMIT ?`;
    const titleNullCursorParams = [...titleNullParams.slice(0, -1), nowMs - 3 * 86_400_000, nowMs - 3 * 86_400_000, 'f-000', 500];
    const titleNonNullCursorSql = `${titleNonNullSql.replace(/\n\s*ORDER BY[\s\S]*$/, '')}
      AND (articles.publishedAt > ? OR (articles.publishedAt = ? AND (articles.createdAt > ? OR (articles.createdAt = ? AND articles.id > ?))))
      ORDER BY articles.publishedAt ASC, articles.createdAt ASC, articles.id ASC LIMIT ?`;
    const titleNonNullCursorParams = [
      ...titleNonNullParams.slice(0, -1),
      nowMs - 3 * 86_400_000, nowMs - 3 * 86_400_000, nowMs - 3 * 86_400_000, nowMs - 3 * 86_400_000, 'f-000', 500,
    ];
    const failedRetrySql = `SELECT id FROM articles INDEXED BY articles_fetch_failed_retry_idx
      WHERE fetchStatus = 'failed' AND nextFetchRetryAt <= ? LIMIT ?`;
    const aiFailedRetrySql = `SELECT id FROM articles INDEXED BY articles_ai_failed_retry_idx
      WHERE aiStatus = 'failed' AND nextAiRetryAt <= ? LIMIT ?`;
    const aiPendingRetrySql = `SELECT id FROM articles INDEXED BY articles_ai_pending_retry_idx
      WHERE aiStatus = 'pending' AND nextAiRetryAt <= ? LIMIT ?`;
    const aiSkippedSql = `SELECT id FROM articles INDEXED BY articles_ai_skipped_idx
      WHERE aiStatus = 'skipped' AND skipCode = ? LIMIT ?`;
    const planFor = async (sql: string, params: unknown[]) => {
      const rows = await db.$queryRawUnsafe<Array<{ detail: string }>>(`EXPLAIN QUERY PLAN ${sql}`, ...params);
      return rows.map((row) => row.detail).join(' | ');
    };
    const pushSettings = { pushMode: 'realtime' as const, minScore: 75, minRelevance: 70 };
    const processPageSql = `SELECT articles.id, articles.title, articles.url, articles.sourceId, articles.publishedAt
      FROM articles LEFT JOIN sources AS j0 ON j0.id = articles.sourceId
      WHERE j0.deletedAt IS NULL AND j0.id IS NOT NULL AND articles.fetchStatus = ?
        AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> ? AND NOT articles.technicalIgnoredStages LIKE ?))
      ORDER BY articles.createdAt DESC LIMIT ? OFFSET ?`;
    const processPageParams = ['pending', '', '%|process|%', 500, 0];
    const analyzeCountSql = `SELECT COUNT(*) AS count FROM articles INDEXED BY articles_clusterStatus_nextClusterRetryAt_createdAt_idx
      WHERE articles.clusterStatus = 'pending' AND articles.aiStatus IN ('pending', 'failed') AND articles.fetchStatus = 'fetched'
        AND articles.eventId IS NULL AND EXISTS (SELECT 1 FROM sources s WHERE s.id = articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL)
        AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|ai|%'))
        AND (articles.nextAiRetryAt IS NULL OR articles.nextAiRetryAt <= ?)`;
    const analyzeCountParams = [nowMs];
    const assertPlans = async () => {
      expect(await planFor(repairSql, repairParams)).toContain('articles_fetchStatus_createdAt_id_idx');
      expect(await planFor(pushSql, pushParams)).toContain('events_push_queue_idx');
      const sitePushPlan = await planFor(sitePushSql, sitePushParams);
      expect(sitePushPlan).toContain('events_site_value_queue_idx');
      expect(sitePushPlan).not.toContain('SCAN events USING INDEX');
      const titleNullPlan = await planFor(titleNullSql, titleNullParams);
      expect(titleNullPlan).toContain('SEARCH articles USING INDEX articles_publishedAt_createdAt_id_idx');
      expect(titleNullPlan).not.toContain('SCAN articles USING INDEX');
      const titleNonNullPlan = await planFor(titleNonNullSql, titleNonNullParams);
      expect(titleNonNullPlan).toContain('SEARCH articles USING INDEX articles_publishedAt_createdAt_id_idx');
      expect(titleNonNullPlan).not.toContain('SCAN articles USING INDEX');
      for (const [sql, params] of [
        [titleNullCursorSql, titleNullCursorParams],
        [titleNonNullCursorSql, titleNonNullCursorParams],
      ] as const) {
        const cursorPlan = await planFor(sql, params);
        expect(cursorPlan).toContain('SEARCH articles USING INDEX articles_publishedAt_createdAt_id_idx');
        expect(cursorPlan).not.toContain('SCAN articles USING INDEX');
      }
      expect(await planFor(failedRetrySql, [nowMs, 1])).toContain('SEARCH articles USING INDEX articles_fetch_failed_retry_idx');
      expect(await planFor(aiFailedRetrySql, [nowMs, 1])).toContain('SEARCH articles USING INDEX articles_ai_failed_retry_idx');
      expect(await planFor(aiPendingRetrySql, [nowMs, 1])).toContain('SEARCH articles USING INDEX articles_ai_pending_retry_idx');
      expect(await planFor(aiSkippedSql, ['technical_exhausted', 1])).toContain('articles_ai_skipped_idx');
      expect(await planFor(processPageSql, processPageParams)).toContain('articles_fetchStatus_createdAt_id_idx');
      expect(await planFor(analyzeCountSql, analyzeCountParams)).toContain('articles_clusterStatus_nextClusterRetryAt_createdAt_idx');
      expect(await countPushableEvents(pushSettings)).toBe(0);
      expect(await hasDuePushableEvent(pushSettings)).toBe(false);
      expect(await findPushableEventBatch(pushSettings)).toEqual([]);
      const siteOnSettings = {
        ...pushSettings,
        siteValueAutoPushEnabled: true,
        siteValueActivatedAt: nowMs - 14 * 86_400_000,
      };
      expect(await countPushableEvents(siteOnSettings)).toBe(0);
      expect(await hasDuePushableEvent(siteOnSettings)).toBe(false);
      expect(await findPushableEventBatch(siteOnSettings)).toEqual([]);
      expect(await resolveRecentPushedEventIds(new Date(nowMs - 14 * 86_400_000), 'exclude')).toEqual([]);
    };

    const indexRows = await db.$queryRawUnsafe<Array<{ name: string; sql: string | null }>>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('articles', 'events')`,
    );
    const indexNames = new Set(indexRows.map((row) => row.name));
    for (const removed of [
      'articles_fetchStatus_idx',
      'articles_brand_createdAt_idx',
      'articles_publicStatus_publicContentUpdatedAt_idx',
      'articles_aiStatus_createdAt_idx',
      'articles_fetchStatus_nextFetchRetryAt_createdAt_idx',
      'articles_aiStatus_nextAiRetryAt_createdAt_idx',
    ]) {
      expect(indexNames.has(removed)).toBe(false);
    }
    for (const partial of [
      'articles_fetch_failed_retry_idx',
      'articles_ai_failed_retry_idx',
      'articles_ai_pending_retry_idx',
      'articles_ai_skipped_idx',
    ]) {
      expect(indexRows.find((row) => row.name === partial)?.sql).toMatch(/ WHERE /);
    }

    await assertPlans();
    await db.$executeRawUnsafe('ANALYZE');
    await assertPlans();
  }, 30_000);

});
