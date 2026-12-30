import type { Article, Event } from '@prisma/client';
import { withTransientSqliteRetry } from '@/lib/sqlite-write-queue';
import { db } from '@/lib/db';
import { getPushTargetStatesForEvents } from '@/lib/push/delivery';
import { withTechnicalStageIgnore } from '@/lib/technical-ignore';
import { isAiRetryWaiting, isTechnicalAiFailure } from '@/contracts/workflow';
import { isTechnicalStageIgnored, parseIgnoredTechnicalStages, type TechnicalStage } from '@/lib/technical-ignore';

export type TechnicalIssue = 'process_failed' | 'ai_failed' | 'ai_waiting' | 'cluster_failed' | 'push_failed';

export interface TechnicalWorkItem {
  articleId: string;
  issues: TechnicalIssue[];
  retryAvailableAt: string | null;
  state: 'auto_retry' | 'waiting' | 'manual';
}

type FailedArticle = Pick<Article,
  'id' | 'fetchStatus' | 'nextFetchRetryAt' | 'clusterStatus' | 'aiStatus' |
  'skipReason' | 'skipCode' | 'nextClusterRetryAt' | 'nextAiRetryAt' | 'technicalIgnoredAt' | 'technicalIgnoredStages'
>;
type PushCandidate = Pick<Event, 'id' | 'representativeArticleId' | 'pushedAt' | 'nextPushRetryAt'> & {
  repIgnoredAt?: Date | null;
  repIgnoredStages?: string | null;
};

const TECHNICAL_QUEUE_TTL_MS = 5_000;
let technicalQueueCache: { expiresAt: number; value: Promise<TechnicalWorkItem[]> } | null = null;

export function invalidateTechnicalWorkQueueCache(): void {
  technicalQueueCache = null;
}

export async function updateTechnicalIgnoreState(
  articleId: string,
  action: 'ignore' | 'restore',
  stage: TechnicalStage | 'all' = 'all',
): Promise<boolean> {
  const current = await db.article.findUnique({
    where: { id: articleId },
    select: { technicalIgnoredAt: true, technicalIgnoredStages: true },
  });
  if (!current) return false;
  const data = withTechnicalStageIgnore(current, stage, action === 'ignore');
  const result = await db.article.updateMany({
    where: { id: articleId },
    data,
  });
  if (result.count === 0) return false;
  try {
    const audit = (db as unknown as { articleReviewAudit?: { create(args: unknown): Promise<unknown> } }).articleReviewAudit;
    await audit?.create({
      data: {
        articleId,
        kind: 'technical_ignore',
        action: `${action}:${stage}`,
        actor: 'admin',
        detail: JSON.stringify({ stage, stages: data.technicalIgnoredStages }),
      },
    });
  } catch (error) {
    console.error('[technical-ignore] audit write failed:', error);
  }
  invalidateTechnicalWorkQueueCache();
  return true;
}

/**
 * 判断是否存在已经到达重试时间的技术失败文章。
 *
 * 该查询只服务于后台恢复调度，不包含来源采集失败：采集失败没有现成
 * Article 可处理，仍由下一次正常采集或人工采集触发。到达最大重试次数
 * 后 next*RetryAt 会被清空，因此自然转为人工处理，不会被自动任务反复捞取。
 */
export async function hasDueTechnicalRecovery(now = new Date()): Promise<boolean> {
  // 每个分支单独按对应索引定位到期重试；UNION ALL + LIMIT 1 在任一分支持有
  // 日志/测试桩时短路，空队列固定四次索引范围探测，不随历史文章线性增长。
  const nowMs = now.getTime();
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT articles.id FROM articles INDEXED BY articles_fetch_failed_retry_idx
    WHERE articles.fetchStatus = 'failed' AND articles.nextFetchRetryAt <= ${nowMs}
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|process|%'
      ))
      AND articles.sourceId IN (SELECT id FROM sources WHERE enabled = 1 AND deletedAt IS NULL)
    UNION ALL
    SELECT articles.id FROM articles INDEXED BY articles_ai_failed_retry_idx
    WHERE articles.aiStatus = 'failed' AND articles.nextAiRetryAt <= ${nowMs}
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|ai|%'
      ))
      AND articles.sourceId IN (SELECT id FROM sources WHERE enabled = 1 AND deletedAt IS NULL)
    UNION ALL
    SELECT articles.id FROM articles INDEXED BY articles_ai_pending_retry_idx
    WHERE articles.aiStatus = 'pending' AND articles.nextAiRetryAt <= ${nowMs}
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|ai|%'
      ))
      AND articles.sourceId IN (SELECT id FROM sources WHERE enabled = 1 AND deletedAt IS NULL)
    UNION ALL
    SELECT articles.id FROM articles
    WHERE articles.clusterStatus = 'failed' AND articles.nextClusterRetryAt <= ${nowMs}
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|cluster|%'
      ))
      AND articles.sourceId IN (SELECT id FROM sources WHERE enabled = 1 AND deletedAt IS NULL)
    LIMIT 1
  `;
  return rows.length > 0;
}

export async function getTechnicalWorkQueue(): Promise<TechnicalWorkItem[]> {
  if (technicalQueueCache && technicalQueueCache.expiresAt > Date.now()) {
    return technicalQueueCache.value;
  }
  const value = buildTechnicalWorkQueue();
  technicalQueueCache = { expiresAt: Date.now() + TECHNICAL_QUEUE_TTL_MS, value };
  void value.catch(() => {
    if (technicalQueueCache?.value === value) technicalQueueCache = null;
  });
  return value;
}

async function buildTechnicalWorkQueue(): Promise<TechnicalWorkItem[]> {
  const [articles, events] = await Promise.all([
    // 分支各自按状态筛选，UNION 合并同篇多项失败。先限制候选，避免每个来源重扫文章表。
    withTransientSqliteRetry(() => db.$queryRaw<FailedArticle[]>`
      SELECT id, fetchStatus, nextFetchRetryAt, clusterStatus, aiStatus,
             skipReason, skipCode, nextClusterRetryAt, nextAiRetryAt,
             technicalIgnoredAt, technicalIgnoredStages
      FROM articles
      WHERE rowid IN (
        SELECT rowid FROM articles WHERE fetchStatus = 'failed'
        UNION SELECT rowid FROM articles WHERE clusterStatus = 'failed'
        UNION SELECT rowid FROM articles WHERE aiStatus = 'failed'
        UNION SELECT rowid FROM articles WHERE aiStatus = 'pending' AND nextAiRetryAt IS NOT NULL
        UNION SELECT rowid FROM articles WHERE aiStatus = 'skipped' AND (skipCode = 'technical_exhausted' OR (skipCode = '' AND skipReason LIKE 'AI 连续失败%'))
      )
      AND sourceId IN (SELECT id FROM sources WHERE enabled = 1 AND deletedAt IS NULL)
    `),
    // 仅排除无投递和全成功的事件，最终失败判定仍由当前启用目标的最新状态决定。
    withTransientSqliteRetry(() => db.$queryRaw<PushCandidate[]>`
      SELECT e.id, e.representativeArticleId, e.pushedAt, e.nextPushRetryAt,
             a.technicalIgnoredAt AS repIgnoredAt, a.technicalIgnoredStages AS repIgnoredStages
      FROM events e
      CROSS JOIN articles a ON a.id = e.representativeArticleId
      CROSS JOIN sources s ON s.id = a.sourceId
      WHERE e.id IN (SELECT eventId FROM push_deliveries WHERE status <> 'succeeded')
        AND e.status = 'active'
        AND s.enabled = 1 AND s.deletedAt IS NULL
    `),
  ]);
  const items = new Map<string, TechnicalWorkItem>();
  for (const article of articles) {
    const ignored = parseIgnoredTechnicalStages(article);
    const issues: TechnicalIssue[] = [];
    const retryDates: Date[] = [];
    let requiresManual = false;
    if (article.fetchStatus === 'failed' && !ignored.has('process')) {
      issues.push('process_failed');
      if (article.nextFetchRetryAt) retryDates.push(article.nextFetchRetryAt);
      else requiresManual = true;
    }
    if (isTechnicalAiFailure(article) && !ignored.has('ai')) {
      issues.push('ai_failed');
      if (article.nextAiRetryAt) retryDates.push(article.nextAiRetryAt);
      else requiresManual = true;
    }
    if (isAiRetryWaiting(article) && !ignored.has('ai')) {
      issues.push('ai_waiting');
      if (article.nextAiRetryAt) retryDates.push(article.nextAiRetryAt);
    }
    if (article.clusterStatus === 'failed' && !ignored.has('cluster')) {
      issues.push('cluster_failed');
      if (article.nextClusterRetryAt) retryDates.push(article.nextClusterRetryAt);
      else requiresManual = true;
    }
    if (issues.length === 0) continue;
    items.set(article.id, {
      articleId: article.id,
      issues,
      retryAvailableAt: retryDates.length > 0 ? new Date(Math.max(...retryDates.map((date) => date.getTime()))).toISOString() : null,
      state: requiresManual ? 'manual' : issues.includes('ai_waiting') ? 'waiting' : 'auto_retry',
    });
  }
  const targetStatesByEvent = await getPushTargetStatesForEvents(events.map((event) => event.id));
  for (const event of events) {
    if (!event.representativeArticleId) continue;
    if (isTechnicalStageIgnored({ technicalIgnoredAt: event.repIgnoredAt, technicalIgnoredStages: event.repIgnoredStages }, 'push')) continue;
    const targetStates = targetStatesByEvent.get(event.id) ?? [];
    const hasUnknown = targetStates.some((target) => target.latestStatus === 'unknown');
    const hasFailure = targetStates.some((target) => target.latestStatus === 'failure' || target.latestStatus === 'unknown');
    if (!hasFailure) continue;
    // 投递失败归因发生于发送时的代表文章，不随当前代表切换漂移。
    const failedTarget = targetStates.find((target) => target.latestStatus === 'unknown')
      ?? targetStates.find((target) => target.latestStatus === 'failure');
    const ownerArticleId = failedTarget?.latestRepresentativeArticleId ?? event.representativeArticleId;
    const retryAt = event.pushedAt || hasUnknown ? null : event.nextPushRetryAt;
    const existing = items.get(ownerArticleId) ?? { articleId: ownerArticleId, issues: [], retryAvailableAt: null, state: retryAt ? 'auto_retry' : 'manual' };
    if (!existing.issues.includes('push_failed')) existing.issues.push('push_failed');
    existing.retryAvailableAt = retryAt?.toISOString() ?? existing.retryAvailableAt;
    // unknown 表示“可能已经投递成功”，任何自动重试都有重复投递风险；
    // 即使旧的 nextPushRetryAt 仍存在，也必须转人工确认。
    if (!retryAt) existing.state = 'manual';
    items.set(existing.articleId, existing);
  }
  return [...items.values()];
}
