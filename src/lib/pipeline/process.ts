import { AUTOMATIC_ARTICLE_SOURCE_FILTER } from '@/lib/pipeline/eligibility';
/**
 * Pipeline / process 阶段应用服务。
 *
 * 单一职责：
 *   - processAllPending：抓取 fetchStatus='pending' 的详情页 → 关键字门控 → 聚类素材准备
 *   - repairPublishedDates：从 rawContent HTML 中提取精确发布时间，覆盖日期-only
 *
 * 历史：
 *   - 逻辑原先内联在 `crawler.ts` 中；B13 抽离后保留：
 *     · MAX_BATCH_SIZE=500、CONCURRENCY=5、DELAY_MS=150、FETCH_TIMEOUT_MS=30_000
 *     · 正文处理失败最多自动重试 5 次，每次间隔 2 小时
 *     · 关键字 DB 异常仅 console.error 不阻塞主流程
 *     · repair 只处理近 7 天 fetched 且有 rawContent 的文章
 */
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { evaluateKeywordFilterDecision, evaluateKeywordMatch } from '@/lib/filter';
import { ARTICLE_FETCH_TIMEOUT_MS, fetchArticleDetail, markArticleFetchFailure } from '@/lib/detail-fetcher';
import { abortableDelay, withTimeout } from '@/lib/shared/async';
import { assertWorkerCanWrite } from '@/lib/execution-write-guard';
import { JobLeaseLostError } from '@/lib/job-context';
import { extractMetaPublishedAt } from '@/lib/date-utils';
import {
  advanceJobProgress,
  startJobStage,
} from '@/lib/job-progress';
import { recordDiscardedItem } from '@/lib/pipeline/discarded-items';
import { recordKeywordCandidates } from '@/lib/keyword-candidate-service';
import { updateArticlePublicationMetadata } from '@/lib/article-metadata-service';
import { notIgnoredForTechnicalStage } from '@/lib/technical-ignore';
import { invalidatePublicArticleCache } from '@/lib/public-article-cache';
import { persistArticleKeywordMatch } from '@/lib/keyword-hit-service';

const MAX_BATCH_SIZE = 500;
const PROCESS_CONCURRENCY = 5;
const PROCESS_DELAY_MS = 150;
const REPAIR_WINDOW_DAYS = 7;
const REPAIR_BATCH_SIZE = 20;
const PROCESS_MAX_RETRIES = 5;

/**
 * Stage 2: Fetch detail pages for all articles with fetchStatus='pending'.
 * Updates fetchStatus='fetched' after a successful fetch with meaningful cleaned text.
 */
export async function processAllPending(signal?: AbortSignal, jobId?: string, forceRetry = false): Promise<{ total: number; processed: number; errors: number; capped: boolean }> {
  await assertWorkerCanWrite(signal);

  // 重置"已抓取但正文为空"的文章，让它们重新进详情页流程。
  // 只恢复尚未归属/未公开的空正文历史文章；已归属或已公开文章不得被常规 process 静默降级。
  // 该条件平时命中 0 行，部分索引 articles_process_reset_idx 仅包含候选行；
  // 使用固定 INDEXED BY 避免 SQLite 在空索引时改走全历史索引。
  const resetTimestamp = Date.now();
  await db.$executeRaw`
    UPDATE articles INDEXED BY articles_process_reset_idx
    SET fetchStatus = 'pending', fetchError = NULL, updatedAt = ${resetTimestamp}
    WHERE EXISTS (
      SELECT 1 FROM sources s
      WHERE s.id = articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL
    )
      AND articles.cleanContent = ''
      AND articles.fetchStatus = 'fetched'
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|process|%'
      ))
      AND articles.eventId IS NULL
      AND articles.clusterStatus = 'pending'
      AND articles.publicStatus = 'unpublished'
  `;

  // 只恢复仍在自动重试额度内、且退避已到期的失败文章。
  // 达到上限的文章保留 failed 终态，等待人工重试或忽略。
  // 使用仅包含 failed 行的部分索引，避免历史 fetched 文章占用重试索引。
  await assertWorkerCanWrite(signal);
  const failedRetryAt = Date.now();
  await db.$executeRaw`
    UPDATE articles INDEXED BY articles_fetch_failed_retry_idx
    SET fetchStatus = 'pending', updatedAt = ${failedRetryAt}
    WHERE articles.fetchStatus = 'failed'
      AND articles.fetchRetryCount < ${PROCESS_MAX_RETRIES}
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|process|%'
      ))
      AND EXISTS (
        SELECT 1 FROM sources s
        WHERE s.id = articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL
      )
      ${forceRetry ? Prisma.empty : Prisma.sql`AND articles.nextFetchRetryAt <= ${failedRetryAt}`}
  `;

  const pendingWhere = {
    ...AUTOMATIC_ARTICLE_SOURCE_FILTER,
    fetchStatus: 'pending' as const,
    ...notIgnoredForTechnicalStage('process'),
  };
  // 无待处理文章时也必须只访问 articles_process_pending_idx（空队列 O(1)），
  // 不能依赖 SQLite 对 eventId/fetchStatus 低选择性的估算。
  const [countRow] = await db.$queryRaw<Array<{ count: bigint | number }>>`
    SELECT COUNT(*) AS count
    FROM articles INDEXED BY articles_process_pending_idx
    WHERE articles.fetchStatus = 'pending'
      AND EXISTS (
        SELECT 1 FROM sources s
        WHERE s.id = articles.sourceId AND s.deletedAt IS NULL AND s.id IS NOT NULL
      )
      AND (articles.technicalIgnoredAt IS NULL OR (
        articles.technicalIgnoredStages <> '' AND articles.technicalIgnoredStages NOT LIKE '%|process|%'
      ))
  `;
  const total = Number(countRow?.count ?? 0);
  if (jobId) await startJobStage(jobId, { stage: 'process', total });
  let processed = 0;
  let errors = 0;
  // 每轮只取固定窗口。详情抓取会把 Article 转为 fetched/failed，因此已处理的
  // 项自然离开 where；不会因积压量把整张待处理列表留在 Node 内存中。
  while (true) {
    await assertWorkerCanWrite(signal);
    const page = await db.article.findMany({
      where: pendingWhere,
      select: { id: true, title: true, url: true, sourceId: true, publishedAt: true },
      orderBy: { createdAt: 'desc' },
      take: MAX_BATCH_SIZE,
    });
    if (page.length === 0) break;
    for (let i = 0; i < page.length; i += PROCESS_CONCURRENCY) {
      await assertWorkerCanWrite(signal);
      const batch = page.slice(i, i + PROCESS_CONCURRENCY);
      const errorsBeforeBatch = errors;
      const results = await Promise.allSettled(batch.map(async (article) => {
        try {
          const content = await withTimeout(
            timeoutSignal => fetchArticleDetail(article.id, 2, timeoutSignal),
            ARTICLE_FETCH_TIMEOUT_MS,
            `详情抓取超时 "${article.title}"`,
            signal,
          );
          await assertWorkerCanWrite(signal);
          if (!content || content.length <= 50) {
            errors++;
            return;
          }

          // 关键词是入库门槛，不能沿用聚类指纹的前窗截断；命中正文后部也必须保留。
          try {
            const text = `${article.title} ${content}`;
            // 品牌白名单命中，或标题本身已是明确的餐饮/零售业态事件，均保留。
            // 便利店、超市、餐厅等行业报道不应因未提及已知品牌而在 AI 前被误删。
            const keywordMatch = await evaluateKeywordMatch(text);
            const decision = evaluateKeywordFilterDecision(keywordMatch, article.title);
            await persistArticleKeywordMatch(article.id, keywordMatch, signal, decision);
            if (!decision.retained) {
              try {
                await assertWorkerCanWrite(signal);
                await recordKeywordCandidates(article.title);
              } catch (candidateError) {
                if (signal?.aborted || candidateError instanceof JobLeaseLostError) throw candidateError;
                await assertWorkerCanWrite(signal);
                console.error('[processAllPending] keyword candidate recording failed:', candidateError);
              }
              await assertWorkerCanWrite(signal);
              const recorded = await recordDiscardedItem({
                sourceId: article.sourceId,
                title: article.title,
                url: article.url,
                reason: keywordMatch.blacklisted ? 'filter:blacklist' : 'filter:keyword',
                detail: keywordMatch.blacklisted
                  ? { matchedKeyword: keywordMatch.blacklistWord || '', sample: text.slice(0, 200) }
                  : { sample: text.slice(0, 200) },
                publishedAt: article.publishedAt?.toISOString(),
              });
              if (!recorded) {
                errors++;
                console.error(`[processAllPending] skipped deleting article=${article.id}: discarded audit failed`);
                return;
              }
              await assertWorkerCanWrite(signal);
              await db.article.delete({ where: { id: article.id } });
              console.log(`[processAllPending] keyword miss: "${article.title}", discarded`);
              return;
            }
          } catch (err) {
            // 关键字 DB 异常时不应阻塞 process —— 宁可放过不可误杀
            if (signal?.aborted || err instanceof JobLeaseLostError) throw err;
            await assertWorkerCanWrite(signal);
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error(`[processAllPending] keyword check failed for article=${article.id}:`, errMsg);
          }

          processed++;
        } catch (err) {
          if (signal?.aborted || err instanceof JobLeaseLostError) throw err;
          await assertWorkerCanWrite(signal);
          errors++;
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error(`[processAllPending] fetch failed for article=${article.id} title="${article.title}":`, errMsg);
          // 超时/运行时异常可能在 fetchArticleDetail 写入失败状态之前从外层返回。
          // 不收口会让这篇文章永久保持 pending，并被 while 循环反复处理。
          await markArticleFetchFailure(article.id, err, { onlyIfPending: true });
        }
      }));
      // 所有同批请求收尾后才能结束 Job，避免释放写入预约时仍有旧请求在执行。
      const rejected = results.find(result => result.status === 'rejected');
      if (rejected?.status === 'rejected') throw rejected.reason;
      await assertWorkerCanWrite(signal);
      if (jobId) {
        await advanceJobProgress(jobId, {
          doneDelta: batch.length,
          errorDelta: errors - errorsBeforeBatch,
          currentItemLabel: batch[batch.length - 1]?.title,
        });
      }
      if (i + PROCESS_CONCURRENCY < page.length) await abortableDelay(PROCESS_DELAY_MS, signal);
    }
  }

  // 修复已抓取文章的 publishedAt：从 rawContent 提取精确时间覆盖列表页的日期-only
  await repairPublishedDates(signal);
  return { total, processed, errors, capped: false };
}

/**
 * 遍历已采集文章，若 publishedAt 为 null 或日期-only（00:00:00），
 * 则尝试从已有 rawContent 提取精确发布时间覆盖列表页的日期-only。
 *
 * 只处理 fetchStatus='fetched' 且有 rawContent 的文章——直接从已抓取的
 * HTML 提取时间，不发起网络请求。pending 文章（从未抓详情）的 publishedAt
 * 会在后续 process 阶段由 fetchArticleDetail 的 extractMetaPublishedAt
 * 自然修复，避免这里重复抓取同一详情页。
 */
export async function repairPublishedDates(signal?: AbortSignal): Promise<void> {
  try {
    // 只扫描近 7 天已 fetched 且有 rawContent 的文章（时间从已有 HTML 提取，不抓网）。
    // 按 createdAt/id 做稳定 keyset 分页；更新 publishedAt 不会影响游标，避免把整周
    // raw HTML 一次装进内存。
    const sevenDaysAgo = new Date(Date.now() - REPAIR_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    let cursor: { createdAt: Date; id: string } | null = null;
    while (true) {
      await assertWorkerCanWrite(signal);
      type RepairPageRow = {
        id: string;
        title: string;
        publishedAt: Date | number | string | null;
        createdAt: Date | number | string;
        eventId: string | null;
      };
      type RepairCandidate = {
        id: string;
        title: string;
        publishedAt: Date | null;
        createdAt: Date;
        eventId: string | null;
      };
      // 第一段只按时间索引分页读取轻量字段；先判断哪些文章确实需要修复，
      // 再按主键读取这些文章的 rawContent，避免把整段窗口的原始 HTML 都读入内存。
      const rawPage: RepairPageRow[] = await db.$queryRaw<RepairPageRow[]>`
        SELECT articles.id, articles.title, articles.publishedAt, articles.createdAt, articles.eventId
        FROM articles INDEXED BY articles_fetchStatus_createdAt_id_idx
        LEFT JOIN sources AS j0 ON j0.id = articles.sourceId
        WHERE j0.deletedAt IS NULL AND j0.id IS NOT NULL
          AND articles.fetchStatus = 'fetched'
          AND articles.rawContent <> ''
          AND articles.createdAt >= ${sevenDaysAgo.getTime()}
          ${cursor ? Prisma.sql`AND (
            articles.createdAt < ${cursor.createdAt.getTime()}
            OR (articles.createdAt = ${cursor.createdAt.getTime()} AND articles.id < ${cursor.id})
          )` : Prisma.empty}
        ORDER BY articles.createdAt DESC, articles.id DESC
        LIMIT ${REPAIR_BATCH_SIZE}
      `;
      const page: RepairCandidate[] = rawPage.map((row) => ({
        id: row.id,
        title: row.title,
        eventId: row.eventId,
        publishedAt: row.publishedAt === null ? null : new Date(row.publishedAt),
        createdAt: new Date(row.createdAt),
      }));
      if (page.length === 0) break;

      const needsRepair = page.filter(article =>
        !article.publishedAt || (article.publishedAt.getUTCHours() + article.publishedAt.getUTCMinutes() + article.publishedAt.getUTCSeconds()) === 0,
      );
      const rawContentById = new Map<string, string>();
      if (needsRepair.length > 0) {
        await assertWorkerCanWrite(signal);
        const rawRows = await db.$queryRaw<Array<{ id: string; rawContent: string }>>`
          SELECT articles.id, articles.rawContent
          FROM articles
          WHERE articles.id IN (${Prisma.join(needsRepair.map((article) => article.id))})
        `;
        for (const row of rawRows) rawContentById.set(row.id, row.rawContent);
      }
      const repairPage = needsRepair.flatMap((article) => {
        const rawContent = rawContentById.get(article.id);
        return rawContent === undefined ? [] : [{ ...article, rawContent }];
      });
      for (let i = 0; i < repairPage.length; i += 5) {
        const batch = repairPage.slice(i, i + 5);
        const results = await Promise.allSettled(
          batch.map(async (article) => {
            try {
              const detailDate = extractMetaPublishedAt(article.rawContent);
              if (detailDate) {
                await assertWorkerCanWrite(signal);
                await db.$transaction(async (tx) => {
                  await assertWorkerCanWrite(signal);
                  await updateArticlePublicationMetadata(article.id, { publishedAt: detailDate }, {
                    eventId: article.eventId ?? null,
                    client: tx,
                    refreshProjection: true,
                    contentChanged: true,
                  });
                  await assertWorkerCanWrite(signal);
                }, { maxWait: 10_000, timeout: 10_000 });
                invalidatePublicArticleCache();
                console.log(`[repairPublishedDates] fixed article=${article.id} title="${article.title}" → ${detailDate.toISOString()}`);
              }
            } catch (err) {
              if (signal?.aborted || err instanceof JobLeaseLostError) throw err;
              await assertWorkerCanWrite(signal);
              console.error(`[repairPublishedDates] failed for article=${article.id}:`, err);
            }
          }),
        );
        const rejected = results.find(result => result.status === 'rejected');
        if (rejected?.status === 'rejected') throw rejected.reason;
      }

      const last = page[page.length - 1];
      cursor = { createdAt: last.createdAt, id: last.id };
      if (page.length < REPAIR_BATCH_SIZE) break;
    }
  } catch (err) {
    if (signal?.aborted || err instanceof JobLeaseLostError) throw err;
    await assertWorkerCanWrite(signal);
    console.error('[repairPublishedDates] error:', err);
  }
}
