import { AUTOMATIC_ARTICLE_SOURCE_FILTER } from '@/lib/pipeline/eligibility';
import { Prisma } from '@prisma/client';
import { EVENT_CLUSTER_MAX_RETRIES } from '@/contracts/event-clustering';
import { db } from '@/lib/db';
import { clusterArticle, markClusterFailure } from '@/lib/event-clustering-service';
import { repairDirtyEvents } from '@/lib/event/event-consistency-service';
import { advanceJobProgress, startJobStage } from '@/lib/job-progress';
import { assertWorkerCanWrite } from '@/lib/execution-write-guard';
import { notIgnoredForTechnicalStage } from '@/lib/technical-ignore';

const MAX_CLUSTER_BATCH = 200;

export function buildClusterPendingWhere(now = new Date(), forceRetry = false): Prisma.ArticleWhereInput {
  return {
    ...AUTOMATIC_ARTICLE_SOURCE_FILTER,
    fetchStatus: 'fetched',
    aiStatus: 'done',
    eventId: null,
    AND: [
      notIgnoredForTechnicalStage('cluster'),
      {
        OR: [
          { clusterStatus: 'pending' },
          { clusterStatus: 'needs_review' },
          { clusterStatus: 'failed', clusterRetryCount: { lt: EVENT_CLUSTER_MAX_RETRIES } },
        ],
      },
      ...(forceRetry ? [] : [{
        OR: [
          { nextClusterRetryAt: null },
          { nextClusterRetryAt: { lte: now } },
        ],
      }]),
    ],
  };
}

const clusterQueueRetryLimit = Prisma.raw(String(EVENT_CLUSTER_MAX_RETRIES));

function buildClusterQueueQuerySql(nowMs: number, retryWindow: boolean, limit?: number) {
  const retryFilter = retryWindow
    ? Prisma.sql`AND (articles.nextClusterRetryAt IS NULL OR articles.nextClusterRetryAt <= ${nowMs})`
    : Prisma.empty;
  const limitClause = limit === undefined ? Prisma.empty : Prisma.sql`LIMIT ${limit}`;
  return Prisma.sql`
    SELECT articles.id, articles.title
    FROM articles INDEXED BY articles_cluster_queue_idx
    WHERE articles.fetchStatus = 'fetched'
      AND articles.aiStatus = 'done'
      AND articles.eventId IS NULL
      AND EXISTS (
        SELECT 1 FROM sources s
        WHERE s.id = articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL
      )
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|cluster|%'
      ))
      AND (
        articles.clusterStatus = 'pending'
        OR articles.clusterStatus = 'needs_review'
        OR (articles.clusterStatus = 'failed' AND articles.clusterRetryCount < ${clusterQueueRetryLimit})
      )
      ${retryFilter}
    ORDER BY articles.publishedAt ASC, articles.createdAt ASC
    ${limitClause}
  `;
}

async function countClusterQueue(nowMs: number, retryWindow: boolean): Promise<number> {
  const [row] = await db.$queryRaw<Array<{ count: bigint | number }>>`
    SELECT COUNT(*) AS count FROM (
      ${buildClusterQueueQuerySql(nowMs, retryWindow)}
    ) AS queue_rows
  `;
  return Number(row?.count ?? 0);
}

export async function clusterAllPending(
  signal?: AbortSignal,
  jobId?: string,
  forceRetry = false,
  repairOnly = false,
): Promise<{ total: number; processed: number; errors: number }> {
  // 调度器的 repairOnly 只负责脏 Event 的快速校正，不能顺带扫描重复键、
  // 候选审核、挂载失败和过期代表文章等全量修复队列。
  if (repairOnly) {
    const repairedDirtyEvents = await repairDirtyEvents(undefined, signal);
    if (repairedDirtyEvents > 0) {
      console.warn(`[clusterAllPending] repaired ${repairedDirtyEvents} dirty Event(s)`);
    }
    return { total: 0, processed: 0, errors: 0 };
  }
  // 历史一致性修复由独立的 repairOnly Job 通过队列分批处理；不能在每次
  // 聚类前重新扫描整张 Article/Event 表，避免数据规模增长后拖慢主流水线。
  // 与 analyze.ts 相同的防重模式：forceRetry 只跳过本 Job 第一次查询的退避；
  // 已尝试过的文章必须遵守 nextClusterRetryAt，避免同一 Job 内无退避地反复
  // 重聚类失败文章（markClusterFailure 不改 eventId，文章不会离开 where）。
  const attemptedArticleIds = new Set<string>();
  const total = await countClusterQueue(Date.now(), !forceRetry);
  if (jobId) await startJobStage(jobId, { stage: 'cluster', total });
  let processed = 0;
  let errors = 0;
  while (true) {
    await assertWorkerCanWrite(signal);
    // 事件候选以发布时间窗召回。历史补采按入库时间会打乱事件先后，
    // 导致同一新闻无法稳定进入同一轮候选池。
    // 队列查询固定使用 articles_cluster_queue_idx，只包含 pending/needs_review/
    // 尚可重试 failed，不会因历史上已耗尽重试的 failed 文章线性扫描。
    const articles = await db.$queryRaw<Array<{ id: string; title: string }>>`
      ${buildClusterQueueQuerySql(
        Date.now(),
        !forceRetry || attemptedArticleIds.size > 0,
        MAX_CLUSTER_BATCH,
      )}
    `;
    if (articles.length === 0) break;
    for (const article of articles) {
      attemptedArticleIds.add(article.id);
      await assertWorkerCanWrite(signal);
      let failed = false;
      try {
        await clusterArticle(article.id, signal);
        processed++;
      } catch (error) {
        if (signal?.aborted) throw error;
        failed = true;
        errors++;
        await markClusterFailure(article.id, error);
        console.error(`[clusterAllPending] failed article=${article.id}:`, error);
      }
      if (jobId) await advanceJobProgress(jobId, { doneDelta: 1, errorDelta: failed ? 1 : 0, currentItemLabel: article.title });
    }
  }
  return { total, processed, errors };
}
