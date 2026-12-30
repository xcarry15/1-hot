/**
 * 轻量隔离的 1x / 100x 历史文章规模回归测量。
 *
 * 只创建临时 SQLite 数据库，不读取项目 db/custom.db，不调用真实来源/AI/Webhook，
 * 不启动调度器或 HTTP 服务。1x 与 100x 使用相同的每日新增密度、相同的固定活动窗口
 * 与相同的新增文章；只有冷历史跨度相差 100 倍（约 50 天 vs 约 13.7 年）。
 *
 * 用法（仓库根目录）：
 *   node_modules/.bin/tsx scripts/measure-history-scaling.ts
 *   SCALE_TMP_DIR=/tmp/opencode node_modules/.bin/tsx scripts/measure-history-scaling.ts
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PRISMA_ENTRY = path.join(PROJECT_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
const DAY_MS = 86_400_000;
const BASE_HISTORY_COUNT = 500;
const FIXED_RECENT_EVENTS = 30;
const FIXED_RECENT_PUSHED = 5;

type StageMetric = {
  name: string;
  wallMs: number;
  cpuMs: number;
  rssDeltaBytes: number;
  result: unknown;
};

type ScaleResult = {
  scale: number;
  historyArticles: number;
  stages: StageMetric[];
  vmSteps: Record<string, number | null>;
  activeCluster: {
    result: unknown;
    articleClusterStatus: string | null;
    auditAction: string | null;
    auditCount: number;
    eventStatus: string | null;
    eventPublicStatus: string | null;
    eventPushRepEligible: boolean | null;
    eventPushRepScore: number | null;
    pushableAfterCluster: number;
  };
};

function runCommand(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const result = spawnSync(command, args, {
    cwd: PROJECT_ROOT,
    env,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return `${result.stdout}${result.stderr}`;
}

function measureSqliteVmSteps(dbPath: string, statements: Record<string, string>): Record<string, number | null> {
  if (!existsSync('/usr/bin/sqlite3') && spawnSync('sqlite3', ['--version'], { encoding: 'utf8' }).status !== 0) {
    return Object.fromEntries(Object.keys(statements).map((key) => [key, null]));
  }
  const output: Record<string, number | null> = {};
  for (const [name, sql] of Object.entries(statements)) {
    const result = spawnSync('sqlite3', [dbPath], {
      input: `.stats on\n${sql}\n`,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    const matches = [...(result.stdout ?? '').matchAll(/Virtual Machine Steps:\s+(\d+)/g)];
    output[name] = matches.length > 0 ? Number(matches.at(-1)![1]) : null;
  }
  return output;
}

async function runWorker(databaseUrl: string, scale: number): Promise<void> {
  process.env.DATABASE_URL = databaseUrl;
  const { db } = await import('../src/lib/db');
  const { processAllPending } = await import('../src/lib/pipeline/process');
  const { analyzeAllPending } = await import('../src/lib/pipeline/analyze');
  const { clusterAllPending } = await import('../src/lib/pipeline/cluster');
  const { hasDueTechnicalRecovery } = await import('../src/lib/technical-work-queue-service');
  const { maybeEnqueueCrawl } = await import('../src/lib/scheduler');
  const { previewPushDelivery } = await import('../src/lib/score-policy-service');
  const { hasDuePushableEvent, findPushableEventBatch } = await import('../src/lib/push/policy');
  const { findRecentPushedEventDuplicate } = await import('../src/lib/event-clustering-service');

  const dbPath = new URL(`file:${databaseUrl.replace(/^file:/, '')}`).pathname;
  const nowMs = Date.now();
  const historyCount = BASE_HISTORY_COUNT * scale;
  const failedCount = Math.max(1, Math.floor(historyCount / 10));
  const jobsCount = Math.max(1, Math.floor(historyCount / 5));
  // 1x=10 篇/天，100x 保持同样密度并向前延伸 100 倍时间跨度。
  const perArticleIntervalMs = DAY_MS / 10;
  const historyStartOffsetMs = 20 * DAY_MS;
  const oldHistoryFloor = nowMs - historyStartOffsetMs - historyCount * perArticleIntervalMs;

  const seedSql = (sql: string, values: Array<string | number>) => db.$executeRawUnsafe(sql, ...values);

  await seedSql(
    `INSERT INTO sources (id,name,type,url,parserConfig,enabled,publicEnabled,status,consecutiveFailures,createdAt,updatedAt)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ['s1', '合成来源', 'html', 'https://example.invalid', '{}', 1, 1, 'normal', 0, oldHistoryFloor - DAY_MS, oldHistoryFloor - DAY_MS],
  );

  await seedSql(
    `WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < ?),
     hist AS (
       SELECT x,
         printf('hist-a-%06d', x) AS aid,
         printf('hist-e-%06d', x) AS eid,
         ? - (? + x + 1) * ? AS ts,
         CASE WHEN x % 20 IN (1,2,3) THEN 1 ELSE 0 END AS low_score
       FROM seq
     )
     INSERT INTO articles (
       id,sourceId,url,title,rawContent,cleanContent,articleBody,contentHash,eventId,clusterStatus,clusteredAt,
       eventSubjects,eventAction,eventObject,eventKey,eventKeyConfidence,fetchStatus,relevance,summary,brand,category,
       keyPoints,score,keywordMatched,eventScore,contentScore,rawScore,adProbability,aiConfidence,isAd,aiModel,aiProvider,
       aiStatus,promptVersion,aiSnapshot,manualOverrides,publicOverride,publicStatus,publicPublishedAt,
       publicContentUpdatedAt,publishedAt,createdAt,updatedAt,fetchRetryCount,clusterRetryCount,technicalIgnoredStages
     )
     SELECT aid,'s1','https://example.invalid/'||aid,'历史文章标题'||x,
       '<html><body><article><p>历史正文内容用于验证扫描边界和索引命中情况。'||x||'</p></article></body></html>',
       '历史正文内容用于验证扫描边界和索引命中情况。'||x,
       '<article>历史正文'||x||'</article>',
       'hash-'||aid,NULL,'clustered',ts,'["主体"]','发布','事项'||x,'key-'||x,90,'fetched',
       CASE WHEN low_score=1 THEN 20 ELSE 80 END,'历史摘要'||x,'品牌'||(x%50),'零售','["要点"]',
       CASE WHEN low_score=1 THEN 20 ELSE 90 END,0,80,80,80,0,80,0,'m','p','done','v25','{}','[]','auto',
       CASE WHEN low_score=1 THEN 'unpublished' ELSE 'published' END,
       CASE WHEN low_score=1 THEN NULL ELSE ts END,
       CASE WHEN low_score=1 THEN NULL ELSE ts END,ts,ts,ts,0,0,''
     FROM hist`,
    [historyCount - 1, nowMs, historyStartOffsetMs, perArticleIntervalMs],
  );

  await seedSql(
    `WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < ?),
     hist AS (
       SELECT x, printf('hist-a-%06d', x) AS aid, printf('hist-e-%06d', x) AS eid,
         ? - (? + x + 1) * ? AS ts,
         CASE WHEN x % 20 IN (1,2,3) THEN 1 ELSE 0 END AS low_score
       FROM seq
     )
     INSERT INTO events (
       id,status,clusterReviewStatus,representativeArticleId,firstSeenAt,lastSeenAt,articleCount,
       publicStatus,publicPublishedAt,publicDateKey,publicSortAt,pushedAt,createdAt,updatedAt
     )
     SELECT eid,'active','confirmed',aid,ts,ts,1,
       CASE WHEN low_score=1 THEN 'unpublished' ELSE 'published' END,
       CASE WHEN low_score=1 THEN NULL ELSE ts END,
       CASE WHEN low_score=1 THEN '' ELSE '2026-12-01' END,
       CASE WHEN low_score=1 THEN NULL ELSE ts END,
       CASE WHEN low_score=1 THEN NULL ELSE ts END,
       ts,ts
     FROM hist`,
    [historyCount - 1, nowMs, historyStartOffsetMs, perArticleIntervalMs],
  );

  await db.$executeRawUnsafe(
    `UPDATE articles SET eventId = (SELECT id FROM events WHERE representativeArticleId = articles.id)
     WHERE id LIKE 'hist-a-%' AND EXISTS (SELECT 1 FROM events WHERE representativeArticleId = articles.id)`,
  );

  await seedSql(
    `WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < ?),
     extra AS (
       SELECT x, printf('fail-a-%06d', x) AS aid,
         ? - ? - x * ? AS ts
       FROM seq
     )
     INSERT INTO articles (
       id,sourceId,url,title,rawContent,cleanContent,articleBody,contentHash,eventId,clusterStatus,clusterRetryCount,
       fetchStatus,relevance,summary,brand,category,keyPoints,score,keywordMatched,eventScore,contentScore,rawScore,
       adProbability,aiConfidence,isAd,aiModel,aiProvider,aiStatus,promptVersion,aiSnapshot,manualOverrides,
       publicOverride,publicStatus,publishedAt,createdAt,updatedAt,technicalIgnoredStages
     )
     SELECT aid,'s1','https://example.invalid/'||aid,'历史失败文章'||x,
       '<html><body><article><p>历史失败正文'||x||'</p></article></body></html>',
       '历史失败正文'||x,'<article>历史失败正文</article>','hash-'||aid,NULL,'failed',5,'fetched',80,
       '历史失败摘要','品牌'||(x%50),'零售','[]',0,0,50,50,50,0,50,0,'m','p','done','v25','{}','[]','auto',
       'unpublished',ts,ts,ts,''
     FROM extra`,
    [failedCount - 1, nowMs, 30 * DAY_MS, perArticleIntervalMs],
  );

  await seedSql(
    `WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < ?),
     jobs AS (
       SELECT x, printf('job-%06d', x) AS id, ? - ? - x * ? AS ts
       FROM seq
     )
     INSERT INTO jobs (id,type,status,payload,result,createdAt,updatedAt,completedAt,idempotencyKey)
     SELECT id,'full','succeeded','{}','{}',ts,ts,ts,'crawl:2025-01-01T'||printf('%02d', x%24)||':'||printf('%02d', x%60)||':00'
     FROM jobs`,
    [jobsCount - 1, nowMs, 20 * DAY_MS, 3_600_000],
  );

  // 固定活动/新增窗口：两个规模完全相同的 30 篇近期已聚类事件，其中 5 篇近期已推送。
  for (let index = 0; index < FIXED_RECENT_EVENTS; index += 1) {
    const articleId = `recent-a-${String(index).padStart(3, '0')}`;
    const eventId = `recent-e-${String(index).padStart(3, '0')}`;
    const ts = new Date(nowMs - (index + 1) * 3_600_000);
    await db.article.create({
      data: {
        id: articleId, sourceId: 's1', url: `https://example.invalid/recent/${articleId}`,
        title: `固定活动窗口文章${index}`, rawContent: `<article><p>固定活动窗口正文${index}</p></article>`,
        cleanContent: `固定活动窗口正文内容${index}，用于保持相同的近期活动密度。`.repeat(3),
        articleBody: `<article>固定活动窗口正文${index}</article>`, contentHash: `recent-hash-${index}`,
        clusterStatus: 'clustered', clusteredAt: ts,
        eventSubjects: '["品牌"]', eventAction: '发布', eventObject: `窗口事项${index}`, eventKey: `recent-key-${index}`,
        eventKeyConfidence: 90, fetchStatus: 'fetched', relevance: 85, summary: `固定摘要${index}`,
        brand: `活动品牌${index}`, category: '零售', keyPoints: '["要点"]', score: 85, eventScore: 80,
        contentScore: 80, rawScore: 80, aiConfidence: 85, isAd: false, aiStatus: 'done', promptVersion: 'v25',
        aiSnapshot: '{}', manualOverrides: '[]', publicOverride: 'auto', publicStatus: 'published',
        publicPublishedAt: ts, publicContentUpdatedAt: ts, publishedAt: ts, createdAt: ts,
      },
    });
    await db.event.create({
      data: {
        id: eventId, status: 'active', clusterReviewStatus: 'confirmed', representativeArticleId: articleId,
        firstSeenAt: ts, lastSeenAt: ts, articleCount: 1, publicStatus: 'published', publicPublishedAt: ts,
        publicDateKey: '2026-12-30', publicSortAt: ts,
        pushedAt: index < FIXED_RECENT_PUSHED ? ts : new Date(nowMs - 30 * DAY_MS),
      },
    });
    await db.article.update({ where: { id: articleId }, data: { eventId } });
  }

  // 固定一条未推送的选址补充事件：用于测量新开关开启后站点分支查询不随冷历史增长。
  const fixedSiteTs = new Date(nowMs - 30 * 60_000);
  await db.article.create({
    data: {
      id: 'recent-site-a', sourceId: 's1', url: 'https://example.invalid/recent/site',
      title: '固定选址活动窗口文章', rawContent: '<article><p>固定选址正文</p></article>',
      cleanContent: '固定选址活动窗口正文内容，用于保持相同的近期活动密度。',
      articleBody: '<article>固定选址活动窗口正文</article>', contentHash: 'recent-site-hash',
      clusterStatus: 'clustered', clusteredAt: fixedSiteTs,
      eventSubjects: '["品牌"]', eventAction: '正式开店', eventObject: '事项', eventKey: 'recent-site-key',
      eventKeyConfidence: 90, fetchStatus: 'fetched', relevance: 80, summary: '固定选址摘要',
      brand: '活动品牌', category: '零售', keyPoints: '["要点"]', score: 55, eventScore: 75,
      contentScore: 80, rawScore: 55, adProbability: 5, aiConfidence: 90, isAd: false, aiStatus: 'done',
      promptVersion: 'v25', aiSnapshot: '{}', manualOverrides: '[]', publicOverride: 'auto',
      publicStatus: 'published', publicPublishedAt: fixedSiteTs, publicContentUpdatedAt: fixedSiteTs,
      publishedAt: fixedSiteTs, createdAt: fixedSiteTs,
      siteValueScore: 80, siteValueRecommend: true, siteValueAutoRecommend: true,
      siteValueAssessment: '{"version":"site-value-v4","score":80,"recommend":true,"autoRecommend":true}',
      siteValueVersion: 'site-value-v4',
    },
  });
  await db.event.create({
    data: {
      id: 'recent-site-e', status: 'active', clusterReviewStatus: 'confirmed',
      representativeArticleId: 'recent-site-a', firstSeenAt: fixedSiteTs, lastSeenAt: fixedSiteTs,
      articleCount: 1, publicStatus: 'published', publicPublishedAt: fixedSiteTs,
      publicDateKey: '2026-12-30', publicSortAt: fixedSiteTs, pushedAt: null, createdAt: fixedSiteTs,
    },
  });
  await db.article.update({ where: { id: 'recent-site-a' }, data: { eventId: 'recent-site-e' } });

  await db.setting.createMany({
    data: [
      { id: 'set-crawl-last', key: 'scheduler_last_crawl_at', value: String(nowMs - 60_000) },
      { id: 'set-crawl-start', key: 'crawl_quiet_start', value: '00:00' },
      { id: 'set-crawl-end', key: 'crawl_quiet_end', value: '00:00' },
      { id: 'set-webhook', key: 'feishu_webhook_url', value: '[]' },
      { id: 'set-site-enabled', key: 'site_value_auto_push_enabled', value: 'false' },
      { id: 'set-site-activated', key: 'site_value_activated_at', value: '' },
    ],
  });

  await db.$executeRawUnsafe('ANALYZE');

  const historyWhereTime = nowMs - 7 * DAY_MS;
  const siteCutoffMs = nowMs - 2 * 3_600_000;
  const siteFrom = `LEFT JOIN articles AS j0 ON j0.id=events.representativeArticleId LEFT JOIN sources AS j1 ON j1.id=j0.sourceId`;
  const siteWhere = `WHERE events.pushedAt IS NULL AND events.pushBlockedReason='' AND events.pushRetryCount < 5 AND events.status='active' AND events.clusterReviewStatus='confirmed' AND events.publicStatus='published' AND events.publicPublishedAt IS NOT NULL AND events.publicPublishedAt >= ${siteCutoffMs} AND events.createdAt >= ${siteCutoffMs} AND events.pushRepEligible=1 AND events.siteValueRecommend=1 AND events.siteValueAutoRecommend=1 AND j0.id IS NOT NULL AND j0.publicStatus='published' AND j0.relevance >= 70 AND j0.isAd=0 AND (j0.adProbability IS NULL OR j0.adProbability < 50) AND j0.aiStatus='done' AND j0.clusterStatus='clustered' AND j0.aiConfidence IS NOT NULL AND j0.aiConfidence >= 70 AND j0.siteValueRecommend=1 AND j0.siteValueAutoRecommend=1 AND j0.siteValueVersion='site-value-v4' AND (j0.technicalIgnoredAt IS NULL OR (j0.technicalIgnoredStages <> '' AND NOT j0.technicalIgnoredStages LIKE '%|push|%')) AND j1.id IS NOT NULL AND j1.publicEnabled=1 AND j1.deletedAt IS NULL AND (events.nextPushRetryAt IS NULL OR events.nextPushRetryAt <= ${nowMs})`;
  const genericFrom = `LEFT JOIN articles AS j0 ON j0.id=events.representativeArticleId LEFT JOIN sources AS j1 ON j1.id=j0.sourceId`;
  const genericWhere = `WHERE events.pushedAt IS NULL AND events.pushBlockedReason='' AND events.pushRetryCount < 5 AND events.status='active' AND events.clusterReviewStatus='confirmed' AND events.pushRepEligible=1 AND events.pushRepScore>=75 AND events.pushRepRelevance>=70 AND j0.score>=75 AND j0.relevance>=70 AND j0.isAd=0 AND j0.aiStatus='done' AND j0.clusterStatus='clustered' AND (j0.technicalIgnoredAt IS NULL OR (j0.technicalIgnoredStages <> '' AND NOT j0.technicalIgnoredStages LIKE '%|push|%')) AND j1.id IS NOT NULL AND j1.deletedAt IS NULL AND j0.id IS NOT NULL AND (events.nextPushRetryAt IS NULL OR events.nextPushRetryAt <= ${nowMs})`;
  const vmStatements: Record<string, string> = {
    process_reset_update: `UPDATE articles INDEXED BY articles_process_reset_idx SET fetchStatus='pending', fetchError=NULL, updatedAt=${nowMs} WHERE EXISTS (SELECT 1 FROM sources s WHERE s.id=articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL) AND articles.cleanContent='' AND articles.fetchStatus='fetched' AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|process|%')) AND articles.eventId IS NULL AND articles.clusterStatus='pending' AND articles.publicStatus='unpublished'`,
    process_pending_count: `SELECT COUNT(*) FROM articles INDEXED BY articles_process_pending_idx WHERE articles.fetchStatus='pending' AND EXISTS (SELECT 1 FROM sources s WHERE s.id=articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL) AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|process|%'))`,
    repair_dates_window: `SELECT articles.id, articles.title, articles.publishedAt, articles.createdAt, articles.eventId FROM articles INDEXED BY articles_fetchStatus_createdAt_id_idx LEFT JOIN sources AS j0 ON j0.id=articles.sourceId WHERE ((j0.deletedAt IS NULL AND j0.id IS NOT NULL) AND articles.fetchStatus='fetched' AND articles.rawContent <> '' AND articles.createdAt >= ${historyWhereTime}) ORDER BY articles.createdAt DESC, articles.id DESC LIMIT 20`,
    title_window_null_page: `SELECT articles.id, articles.title, articles.createdAt FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx WHERE articles.id <> 'active-a' AND articles.aiStatus='done' AND articles.clusterStatus IN ('clustered','needs_review') AND articles.eventId IS NOT NULL AND articles.publishedAt IS NULL AND articles.createdAt >= ${nowMs - 14 * DAY_MS} AND articles.createdAt <= ${nowMs + 14 * DAY_MS} ORDER BY articles.createdAt ASC, articles.id ASC LIMIT 500`,
    title_window_nonnull_page: `SELECT articles.id, articles.title, articles.publishedAt, articles.createdAt FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx WHERE articles.id <> 'active-a' AND articles.aiStatus='done' AND articles.clusterStatus IN ('clustered','needs_review') AND articles.eventId IS NOT NULL AND articles.publishedAt IS NOT NULL AND articles.publishedAt >= ${nowMs - 14 * DAY_MS} AND articles.publishedAt <= ${nowMs + 14 * DAY_MS} ORDER BY articles.publishedAt ASC, articles.createdAt ASC, articles.id ASC LIMIT 500`,
    title_window_null_cursor_page: `SELECT articles.id, articles.title, articles.createdAt FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx WHERE articles.id <> 'active-a' AND articles.aiStatus='done' AND articles.clusterStatus IN ('clustered','needs_review') AND articles.eventId IS NOT NULL AND articles.publishedAt IS NULL AND articles.createdAt >= ${nowMs - 14 * DAY_MS} AND articles.createdAt <= ${nowMs + 14 * DAY_MS} AND (articles.createdAt > ${nowMs - 2 * 3_600_000} OR (articles.createdAt = ${nowMs - 2 * 3_600_000} AND articles.id > 'recent-a-999')) ORDER BY articles.createdAt ASC, articles.id ASC LIMIT 500`,
    title_window_nonnull_cursor_page: `SELECT articles.id, articles.title, articles.publishedAt, articles.createdAt FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx WHERE articles.id <> 'active-a' AND articles.aiStatus='done' AND articles.clusterStatus IN ('clustered','needs_review') AND articles.eventId IS NOT NULL AND articles.publishedAt IS NOT NULL AND articles.publishedAt >= ${nowMs - 14 * DAY_MS} AND articles.publishedAt <= ${nowMs + 14 * DAY_MS} AND (articles.publishedAt > ${nowMs - 2 * 3_600_000} OR (articles.publishedAt = ${nowMs - 2 * 3_600_000} AND (articles.createdAt > ${nowMs - 2 * 3_600_000} OR (articles.createdAt = ${nowMs - 2 * 3_600_000} AND articles.id > 'recent-a-999')))) ORDER BY articles.publishedAt ASC, articles.createdAt ASC, articles.id ASC LIMIT 500`,
    cluster_queue_count: `SELECT COUNT(*) FROM (SELECT articles.id, articles.title FROM articles INDEXED BY articles_cluster_queue_idx WHERE articles.fetchStatus='fetched' AND articles.aiStatus='done' AND articles.eventId IS NULL AND EXISTS (SELECT 1 FROM sources s WHERE s.id=articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL) AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|cluster|%')) AND (articles.clusterStatus='pending' OR articles.clusterStatus='needs_review' OR (articles.clusterStatus='failed' AND articles.clusterRetryCount < 5)) AND (articles.nextClusterRetryAt IS NULL OR articles.nextClusterRetryAt <= ${nowMs}) ORDER BY articles.publishedAt ASC, articles.createdAt ASC) AS queue_rows`,
    cluster_queue_page: `SELECT articles.id, articles.title FROM articles INDEXED BY articles_cluster_queue_idx WHERE articles.fetchStatus='fetched' AND articles.aiStatus='done' AND articles.eventId IS NULL AND EXISTS (SELECT 1 FROM sources s WHERE s.id=articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL) AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|cluster|%')) AND (articles.clusterStatus='pending' OR articles.clusterStatus='needs_review' OR (articles.clusterStatus='failed' AND articles.clusterRetryCount < 5)) AND (articles.nextClusterRetryAt IS NULL OR articles.nextClusterRetryAt <= ${nowMs}) ORDER BY articles.publishedAt ASC, articles.createdAt ASC LIMIT 200`,
    technical_recovery: `SELECT articles.id FROM articles INDEXED BY articles_fetch_failed_retry_idx WHERE articles.fetchStatus='failed' AND articles.nextFetchRetryAt <= ${nowMs} AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|process|%')) AND articles.sourceId IN (SELECT id FROM sources WHERE enabled=1 AND deletedAt IS NULL) UNION ALL SELECT articles.id FROM articles INDEXED BY articles_ai_failed_retry_idx WHERE articles.aiStatus='failed' AND articles.nextAiRetryAt <= ${nowMs} AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|ai|%')) AND articles.sourceId IN (SELECT id FROM sources WHERE enabled=1 AND deletedAt IS NULL) UNION ALL SELECT articles.id FROM articles INDEXED BY articles_ai_pending_retry_idx WHERE articles.aiStatus='pending' AND articles.nextAiRetryAt <= ${nowMs} AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|ai|%')) AND articles.sourceId IN (SELECT id FROM sources WHERE enabled=1 AND deletedAt IS NULL) UNION ALL SELECT articles.id FROM articles WHERE articles.clusterStatus='failed' AND articles.nextClusterRetryAt <= ${nowMs} AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|cluster|%')) AND articles.sourceId IN (SELECT id FROM sources WHERE enabled=1 AND deletedAt IS NULL) LIMIT 1`,
    crawl_job_latest: `SELECT createdAt FROM jobs WHERE type='full' AND idempotencyKey LIKE 'crawl:%' ORDER BY createdAt DESC LIMIT 1`,
    pushable_first: `SELECT events.id FROM events INDEXED BY events_push_queue_idx LEFT JOIN articles AS j0 ON j0.id=events.representativeArticleId LEFT JOIN sources AS j1 ON j1.id=j0.sourceId WHERE (events.pushedAt IS NULL AND events.pushBlockedReason='' AND events.pushRetryCount < 5 AND events.status='active' AND events.clusterReviewStatus='confirmed' AND events.pushRepEligible=1 AND events.pushRepScore>=75 AND events.pushRepRelevance>=70 AND (j0.score>=75 AND j0.relevance>=70 AND j0.isAd=0 AND j0.aiStatus='done' AND j0.clusterStatus='clustered' AND (j0.technicalIgnoredAt IS NULL OR (j0.technicalIgnoredStages <> '' AND NOT j0.technicalIgnoredStages LIKE '%|push|%')) AND (j1.deletedAt IS NULL AND j1.id IS NOT NULL) AND j0.id IS NOT NULL) AND (events.nextPushRetryAt IS NULL OR events.nextPushRetryAt <= ${nowMs})) LIMIT 1`,
    site_pushable_first: `SELECT events.id FROM events INDEXED BY events_site_value_queue_idx ${siteFrom} ${siteWhere} LIMIT 1`,
    site_pushable_union_count: `SELECT COUNT(*) AS count FROM (SELECT events.id FROM events INDEXED BY events_push_queue_idx ${genericFrom} ${genericWhere} UNION SELECT events.id FROM events INDEXED BY events_site_value_queue_idx ${siteFrom} ${siteWhere}) AS pushable_events`,
    analyze_count: `SELECT COUNT(*) AS count FROM articles INDEXED BY articles_clusterStatus_nextClusterRetryAt_createdAt_idx WHERE articles.clusterStatus='pending' AND articles.aiStatus IN ('pending','failed') AND articles.fetchStatus='fetched' AND articles.eventId IS NULL AND EXISTS (SELECT 1 FROM sources s WHERE s.id=articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL) AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|ai|%')) AND (articles.nextAiRetryAt IS NULL OR articles.nextAiRetryAt <= ${nowMs})`,
    analyze_page: `SELECT articles.id FROM articles INDEXED BY articles_clusterStatus_nextClusterRetryAt_createdAt_idx WHERE articles.clusterStatus='pending' AND articles.aiStatus IN ('pending','failed') AND articles.fetchStatus='fetched' AND articles.eventId IS NULL AND EXISTS (SELECT 1 FROM sources s WHERE s.id=articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL) AND (articles.technicalIgnoredAt IS NULL OR (articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|ai|%')) AND (articles.nextAiRetryAt IS NULL OR articles.nextAiRetryAt <= ${nowMs}) ORDER BY articles.createdAt ASC LIMIT 100`,
  };
  const vmSteps = measureSqliteVmSteps(dbPath, vmStatements);

  const stages: StageMetric[] = [];
  async function measure(name: string, operation: () => Promise<unknown> | unknown): Promise<unknown> {
    const cpuBefore = process.cpuUsage();
    const rssBefore = process.memoryUsage().rss;
    const wallStart = performance.now();
    const result = await operation();
    const wallMs = performance.now() - wallStart;
    const cpu = process.cpuUsage(cpuBefore);
    const cpuMs = (cpu.user + cpu.system) / 1000;
    const rssDeltaBytes = process.memoryUsage().rss - rssBefore;
    stages.push({ name, wallMs: Number(wallMs.toFixed(2)), cpuMs: Number(cpuMs.toFixed(2)), rssDeltaBytes, result });
    return result;
  }

  const schedulerSettings: Record<string, string> = {
    auto_crawl_enabled: 'true',
    crawl_interval_min: '120',
    crawl_quiet_start: '00:00',
    crawl_quiet_end: '00:00',
    scheduler_last_crawl_at: String(nowMs - 60_000),
  };

  await measure('processAllPending(no backlog)', () => processAllPending());
  await measure('analyzeAllPending(no backlog)', () => analyzeAllPending());
  await measure('clusterAllPending(no backlog)', () => clusterAllPending());
  await measure('hasDueTechnicalRecovery', () => hasDueTechnicalRecovery(new Date()));
  await measure('maybeEnqueueCrawl(not due)', () => maybeEnqueueCrawl(schedulerSettings));
  await measure('previewPushDelivery(no due)', () => previewPushDelivery(75, 70, 'realtime'));
  await measure('findRecentPushedEventDuplicate', () => findRecentPushedEventDuplicate('recent-a-000', 'recent-e-000'));

  await db.setting.updateMany({ where: { key: 'site_value_auto_push_enabled' }, data: { value: 'true' } });
  await db.setting.updateMany({ where: { key: 'site_value_activated_at' }, data: { value: String(siteCutoffMs) } });
  const siteOnSettings = {
    pushMode: 'realtime' as const,
    minScore: 75,
    minRelevance: 70,
    siteValueAutoPushEnabled: true,
    siteValueActivatedAt: siteCutoffMs,
  };
  await measure('previewPushDelivery(site on, fixed site due)', () => previewPushDelivery(75, 70, 'realtime'));
  await measure('hasDuePushableEvent(site on)', () => hasDuePushableEvent(siteOnSettings));
  await measure('findPushableEventBatch(site on)', async () => (
    (await findPushableEventBatch(siteOnSettings)).map((row) => row.id).sort()
  ));

  // 固定的一条新增待聚类文章；两个规模下应得到相同处理结果与相同发布/推送物化状态。
  await db.article.create({
    data: {
      id: 'active-a', sourceId: 's1', url: 'https://example.invalid/active', title: '固定新增活动窗口唯一标题AAA',
      rawContent: '<article><p>活动窗口正文</p></article>',
      cleanContent: '固定新增活动窗口正文内容，用于验证聚类结果与发布状态一致。'.repeat(3),
      articleBody: '<article>活动窗口正文</article>', contentHash: 'active-hash', eventSubjects: '[]',
      eventAction: '', eventObject: '', eventKey: 'active-key', eventKeyConfidence: 90, fetchStatus: 'fetched',
      aiStatus: 'done', clusterStatus: 'pending', relevance: 85, score: 85, isAd: false,
      publicOverride: 'auto', publishedAt: new Date(), createdAt: new Date(),
    },
  });
  await measure('clusterAllPending(fixed 1 new)', () => clusterAllPending());
  const activeArticle = await db.article.findUnique({ where: { id: 'active-a' }, select: { eventId: true, clusterStatus: true } });
  const activeEvent = activeArticle?.eventId
    ? await db.event.findUnique({
      where: { id: activeArticle.eventId },
      select: { status: true, publicStatus: true, pushRepEligible: true, pushRepScore: true },
    })
    : null;
  const activeAudits = await db.eventClusterAudit.findMany({ where: { articleId: 'active-a' }, select: { action: true } });
  const pushableAfterCluster = await measure('previewPushDelivery(1 new due)', () => previewPushDelivery(75, 70, 'realtime'));

  const result: ScaleResult = {
    scale,
    historyArticles: historyCount,
    stages,
    vmSteps,
    activeCluster: {
      result: stages.find((stage) => stage.name.includes('fixed 1 new'))?.result ?? null,
      articleClusterStatus: activeArticle?.clusterStatus ?? null,
      auditAction: activeAudits[0]?.action ?? null,
      auditCount: activeAudits.length,
      eventStatus: activeEvent?.status ?? null,
      eventPublicStatus: activeEvent?.publicStatus ?? null,
      eventPushRepEligible: activeEvent?.pushRepEligible ?? null,
      eventPushRepScore: activeEvent?.pushRepScore ?? null,
      pushableAfterCluster: (pushableAfterCluster as { pushable?: number })?.pushable ?? -1,
    },
  };
  console.log(`__RESULT__${JSON.stringify(result)}`);
  await db.$disconnect();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === '--worker') {
    await runWorker(args[1], Number(args[2]));
    return;
  }

  const baseTmp = process.env.SCALE_TMP_DIR
    ? path.resolve(process.env.SCALE_TMP_DIR)
    : (existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir());
  const tempDir = mkdtempSync(path.join(baseTmp, 'hot-history-scale-'));
  const tsxCli = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'tsx');
  const results: ScaleResult[] = [];
  try {
    for (const scale of [1, 100]) {
      const dbPath = path.join(tempDir, `scale-${scale}.db`);
      const databaseUrl = `file:${dbPath}`;
      writeFileSync(dbPath, '');
      runCommand(process.execPath, [PRISMA_ENTRY, 'migrate', 'deploy'], {
        ...process.env,
        DATABASE_URL: databaseUrl,
      });
      const output = runCommand(tsxCli, [__filename, '--worker', databaseUrl, String(scale)], {
        ...process.env,
        DATABASE_URL: databaseUrl,
      });
      const line = output.split(/\r?\n/).find((entry) => entry.startsWith('__RESULT__'));
      if (!line) throw new Error(`worker ${scale} 没有输出结果：\n${output}`);
      results.push(JSON.parse(line.slice('__RESULT__'.length)) as ScaleResult);
    }
  } finally {
    if (!process.argv.includes('--keep')) rmSync(tempDir, { recursive: true, force: true });
  }

  const [one, hundred] = results;
  const stageNames = one.stages.map((stage) => stage.name);
  let regression = false;
  console.log(`历史文章规模对比：1x=${one.historyArticles} 篇，100x=${hundred.historyArticles} 篇（固定相同近期活动/新增集）`);
  console.log('阶段 | 1x wall/cpu ms (ΔRSS MB) | 100x wall/cpu ms (ΔRSS MB) | 100x/1x wall | 结果一致');
  for (const name of stageNames) {
    const a = one.stages.find((stage) => stage.name === name)!;
    const b = hundred.stages.find((stage) => stage.name === name)!;
    const same = JSON.stringify(a.result) === JSON.stringify(b.result);
    const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
    console.log(`${name} | ${a.wallMs}/${a.cpuMs} (${mb(a.rssDeltaBytes)}) | ${b.wallMs}/${b.cpuMs} (${mb(b.rssDeltaBytes)}) | ${(b.wallMs / Math.max(a.wallMs, 0.01)).toFixed(2)} | ${same ? 'yes' : 'NO'}`);
    if (!same) regression = true;
  }
  console.log('\nSQLite VM steps（确定性）| 1x | 100x | 比值');
  for (const name of Object.keys(one.vmSteps)) {
    const a = one.vmSteps[name];
    const b = hundred.vmSteps[name];
    const ratio = a && b ? b / a : null;
    console.log(`${name} | ${a ?? 'n/a'} | ${b ?? 'n/a'} | ${ratio == null ? 'n/a' : ratio.toFixed(2)}`);
    if (ratio != null && ratio > 3) regression = true;
  }
  console.log('\n固定新增聚类/发布/推送物化结果：');
  console.log(JSON.stringify({ one: one.activeCluster, hundred: hundred.activeCluster }, null, 2));
  if (JSON.stringify(one.activeCluster) !== JSON.stringify(hundred.activeCluster)) regression = true;
  if (regression) {
    console.error('历史规模回归检查未通过：存在结果差异或 VM steps 100x/1x > 3');
    process.exitCode = 1;
  } else {
    console.log('\n历史规模回归检查通过：结果一致，关键查询 VM steps 不随冷历史线性增长。');
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
