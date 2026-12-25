import type { Article, Event } from '@prisma/client';
import { withTransientSqliteRetry } from '@/lib/sqlite-write-queue';
import { db } from '@/lib/db';
import { getPushTargetStatesForEvents } from '@/lib/push/delivery';
import { isAiRetryWaiting, isTechnicalAiFailure } from '@/contracts/workflow';

export type TechnicalIssue = 'process_failed' | 'ai_failed' | 'ai_waiting' | 'cluster_failed' | 'push_failed';

export interface TechnicalWorkItem {
  articleId: string;
  issues: TechnicalIssue[];
  retryAvailableAt: string | null;
  state: 'auto_retry' | 'waiting' | 'manual';
}

type FailedArticle = Pick<Article,
  'id' | 'fetchStatus' | 'nextFetchRetryAt' | 'clusterStatus' | 'aiStatus' |
  'skipReason' | 'nextClusterRetryAt' | 'nextAiRetryAt'
>;
type PushCandidate = Pick<Event, 'id' | 'representativeArticleId' | 'pushedAt' | 'nextPushRetryAt'>;

const TECHNICAL_QUEUE_TTL_MS = 5_000;
let technicalQueueCache: { expiresAt: number; value: Promise<TechnicalWorkItem[]> } | null = null;

export function invalidateTechnicalWorkQueueCache(): void {
  technicalQueueCache = null;
}

export async function updateTechnicalIgnoreState(
  articleId: string,
  action: 'ignore' | 'restore',
): Promise<boolean> {
  const result = await db.article.updateMany({
    where: { id: articleId },
    data: { technicalIgnoredAt: action === 'ignore' ? new Date() : null },
  });
  if (result.count === 0) return false;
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
  const article = await db.article.findFirst({
    where: {
      technicalIgnoredAt: null,
      source: { is: { enabled: true, deletedAt: null } },
      OR: [
        { fetchStatus: 'failed', nextFetchRetryAt: { lte: now } },
        { aiStatus: 'failed', nextAiRetryAt: { lte: now } },
        { aiStatus: 'pending', nextAiRetryAt: { lte: now } },
        { clusterStatus: 'failed', nextClusterRetryAt: { lte: now } },
      ],
    },
    select: { id: true },
  });
  return Boolean(article);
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
             skipReason, nextClusterRetryAt, nextAiRetryAt
      FROM articles
      WHERE rowid IN (
        SELECT rowid FROM articles WHERE fetchStatus = 'failed'
        UNION SELECT rowid FROM articles WHERE clusterStatus = 'failed'
        UNION SELECT rowid FROM articles WHERE aiStatus = 'failed'
        UNION SELECT rowid FROM articles WHERE aiStatus = 'pending' AND nextAiRetryAt IS NOT NULL
        UNION SELECT rowid FROM articles WHERE aiStatus = 'skipped' AND skipReason LIKE 'AI 连续失败%'
      )
      AND technicalIgnoredAt IS NULL
      AND sourceId IN (SELECT id FROM sources WHERE enabled = 1 AND deletedAt IS NULL)
    `),
    // 仅排除无投递和全成功的事件，最终失败判定仍由当前启用目标的最新状态决定。
    withTransientSqliteRetry(() => db.$queryRaw<PushCandidate[]>`
      SELECT e.id, e.representativeArticleId, e.pushedAt, e.nextPushRetryAt
      FROM events e
      CROSS JOIN articles a ON a.id = e.representativeArticleId
      CROSS JOIN sources s ON s.id = a.sourceId
      WHERE e.id IN (SELECT eventId FROM push_deliveries WHERE status <> 'succeeded')
        AND e.status = 'active' AND a.technicalIgnoredAt IS NULL
        AND s.enabled = 1 AND s.deletedAt IS NULL
    `),
  ]);
  const items = new Map<string, TechnicalWorkItem>();
  for (const article of articles) {
    const issues: TechnicalIssue[] = [];
    const retryDates: Date[] = [];
    let requiresManual = false;
    if (article.fetchStatus === 'failed') {
      issues.push('process_failed');
      if (article.nextFetchRetryAt) retryDates.push(article.nextFetchRetryAt);
      else requiresManual = true;
    }
    if (isTechnicalAiFailure(article)) {
      issues.push('ai_failed');
      if (article.nextAiRetryAt) retryDates.push(article.nextAiRetryAt);
      else requiresManual = true;
    }
    if (isAiRetryWaiting(article)) {
      issues.push('ai_waiting');
      if (article.nextAiRetryAt) retryDates.push(article.nextAiRetryAt);
    }
    if (article.clusterStatus === 'failed') {
      issues.push('cluster_failed');
      if (article.nextClusterRetryAt) retryDates.push(article.nextClusterRetryAt);
      else requiresManual = true;
    }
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
    const targetStates = targetStatesByEvent.get(event.id) ?? [];
    const hasUnknown = targetStates.some((target) => target.latestStatus === 'unknown');
    const hasFailure = targetStates.some((target) => target.latestStatus === 'failure' || target.latestStatus === 'unknown');
    if (!hasFailure) continue;
    const retryAt = event.pushedAt || hasUnknown ? null : event.nextPushRetryAt;
    const existing = items.get(event.representativeArticleId) ?? { articleId: event.representativeArticleId, issues: [], retryAvailableAt: null, state: retryAt ? 'auto_retry' : 'manual' };
    if (!existing.issues.includes('push_failed')) existing.issues.push('push_failed');
    existing.retryAvailableAt = retryAt?.toISOString() ?? existing.retryAvailableAt;
    // unknown 表示“可能已经投递成功”，任何自动重试都有重复投递风险；
    // 即使旧的 nextPushRetryAt 仍存在，也必须转人工确认。
    if (!retryAt) existing.state = 'manual';
    items.set(existing.articleId, existing);
  }
  return [...items.values()];
}
