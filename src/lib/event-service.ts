import { db } from '@/lib/db';
import { invalidatePublicArticleCache } from '@/lib/public-article-cache';
import { refreshEventPublicPublication } from '@/lib/public-publication-service';
import { isRepresentativeEligible as isReleaseRepresentativeEligible } from '@/lib/event-release-policy';
import { eventDate } from '@/lib/event/event-representative';
import { transitionPublicLifecycle } from '@/lib/public-state-transition';
import {
  recalculateEvent,
  releaseRepresentativeOwnership,
} from '@/lib/event/event-recalculation-service';
import type { Prisma } from '@prisma/client';
export {
  deriveEventClusterReviewStatus,
  selectRepresentativeCandidate,
  sharedBrands,
  type RepresentativeCandidate,
} from '@/lib/event/event-representative';
export { getSameBrandCandidates, searchActiveEvents } from '@/lib/event/event-query-service';
export { getEventArticles } from '@/lib/event/event-query-service';
export {
  recalculateEventsInTransaction,
  reconcileEventAfterArticleDeletionInTransaction,
  type ArticleDeletionEventResult,
} from '@/lib/event/event-recalculation-service';

const EVENT_MUTATION_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

async function recordReviewAudit(
  client: Prisma.TransactionClient,
  data: { articleId: string; kind: string; action: string; detail?: Record<string, unknown>; actor?: string },
): Promise<void> {
  const audit = (client as unknown as {
    articleReviewAudit?: { create(args: unknown): Promise<unknown> };
  }).articleReviewAudit;
  await audit?.create({
    data: {
      articleId: data.articleId,
      kind: data.kind,
      action: data.action,
      actor: data.actor ?? 'admin',
      detail: JSON.stringify(data.detail ?? {}),
    },
  });
}

export function isClusterReviewMutable(article: { clusterStatus: string }): boolean {
  return article.clusterStatus === 'needs_review';
}

async function refreshEventRepresentatives(client: Prisma.TransactionClient, eventIds: string[]): Promise<void> {
  for (const eventId of [...new Set(eventIds)]) await refreshEventPublicPublication(eventId, client);
}

export async function confirmIndependentArticle(eventId: string, articleId: string): Promise<boolean> {
  const updated = await db.$transaction(async (tx) => {
    const event = await tx.event.findUnique({
      where: { id: eventId },
      select: { status: true, clusterReviewStatus: true, _count: { select: { articles: true } } },
    });
    // “确认独立事件”只适用于系统单独建立的单篇待复核 Event。
    // 多成员 Event 必须通过拆分/移动明确表达人工归属，不能悄悄把一篇成员标成已确认。
    if (event?.status !== 'active' || event.clusterReviewStatus !== 'pending' || event._count.articles !== 1) return false;
    const article = await tx.article.findFirst({
      where: { id: articleId, eventId, aiStatus: 'done', clusterStatus: 'needs_review' },
      select: { id: true },
    });
    if (!article) return false;
    await tx.article.update({
      where: { id: articleId },
      data: { clusterStatus: 'clustered', clusteredAt: new Date(), clusterError: null },
    });
    await recalculateEvent(tx, eventId);
    await tx.eventClusterAudit.create({
      data: {
        articleId,
        assignedEventId: eventId,
        actor: 'admin',
        action: 'confirm_independent',
        decisionSource: 'admin',
        confidence: null,
        evidence: JSON.stringify({ eventId }),
      },
    });
    await recordReviewAudit(tx, { articleId, kind: 'cluster_review', action: 'confirm_independent', detail: { eventId } });
    await refreshEventRepresentatives(tx, [eventId]);
    return true;
  }, EVENT_MUTATION_TRANSACTION_OPTIONS);
  if (updated) invalidatePublicArticleCache();
  return updated;
}

/**
 * 显式聚类复核确认入口：把待复核文章归入指定已确认事件，或确认其独立归属。
 * 只处理 needs_review 文章且必须显式调用；普通 move/split/merge 不会自动确认。
 */
export async function confirmClusterReview(
  articleId: string,
  targetEventId?: string,
  actor = 'admin',
): Promise<boolean> {
  const updated = await db.$transaction(async (tx) => {
    const article = await tx.article.findUnique({
      where: { id: articleId },
      select: {
        id: true, eventId: true, clusterStatus: true, aiStatus: true,
        publishedAt: true, createdAt: true,
      },
    });
    if (!article || article.clusterStatus !== 'needs_review' || article.aiStatus !== 'done' || !article.eventId) return false;
    const sourceEventId = article.eventId;
    const source = await tx.event.findUnique({
      where: { id: sourceEventId },
      select: { id: true, status: true, clusterReviewStatus: true, _count: { select: { articles: true } } },
    });
    if (!source || source.status !== 'active') return false;

    if (targetEventId) {
      if (targetEventId === sourceEventId) return false;
      const target = await tx.event.findUnique({
        where: { id: targetEventId },
        select: { id: true, status: true, clusterReviewStatus: true },
      });
      if (!target || target.status !== 'active' || target.clusterReviewStatus !== 'confirmed') return false;
      await tx.article.update({
        where: { id: articleId, eventId: sourceEventId },
        data: {
          eventId: targetEventId,
          clusterStatus: 'clustered',
          clusteredAt: new Date(),
          clusterError: null,
          clusterRetryCount: 0,
          nextClusterRetryAt: null,
        },
      });
      await recalculateEvent(tx, sourceEventId);
      await recalculateEvent(tx, targetEventId);
      await tx.eventClusterAudit.create({
        data: {
          articleId,
          assignedEventId: targetEventId,
          candidateEventId: sourceEventId,
          actor,
          action: 'confirm_existing',
          decisionSource: 'admin',
          confidence: null,
          evidence: JSON.stringify({ sourceEventId, targetEventId, explicit: true }),
        },
      });
      await recordReviewAudit(tx, {
        articleId, kind: 'cluster_review', action: 'confirm_existing', actor,
        detail: { sourceEventId, targetEventId },
      });
      await refreshEventRepresentatives(tx, [sourceEventId, targetEventId]);
      return true;
    }

    const seenAt = article.publishedAt ?? article.createdAt;
    let assignedEventId = sourceEventId;
    if (source._count.articles > 1) {
      const created = await tx.event.create({
        data: {
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
          articleCount: 1,
          clusterReviewStatus: 'confirmed',
          representativeArticleId: null,
        },
        select: { id: true },
      });
      assignedEventId = created.id;
      await tx.article.update({
        where: { id: articleId, eventId: sourceEventId },
        data: {
          eventId: created.id,
          clusterStatus: 'clustered',
          clusteredAt: new Date(),
          clusterError: null,
          clusterRetryCount: 0,
          nextClusterRetryAt: null,
        },
      });
      await recalculateEvent(tx, sourceEventId);
      await recalculateEvent(tx, created.id);
    } else {
      if (source.clusterReviewStatus !== 'pending') return false;
      await tx.article.update({
        where: { id: articleId, eventId: sourceEventId },
        data: {
          clusterStatus: 'clustered',
          clusteredAt: new Date(),
          clusterError: null,
          clusterRetryCount: 0,
          nextClusterRetryAt: null,
        },
      });
      await recalculateEvent(tx, sourceEventId);
    }
    await tx.eventClusterAudit.create({
      data: {
        articleId,
        assignedEventId,
        candidateEventId: sourceEventId,
        actor,
        action: 'confirm_independent',
        decisionSource: 'admin',
        confidence: null,
        evidence: JSON.stringify({ eventId: assignedEventId, sourceEventId, explicit: true }),
      },
    });
    await recordReviewAudit(tx, {
      articleId, kind: 'cluster_review', action: 'confirm_independent', actor,
      detail: { eventId: assignedEventId, sourceEventId },
    });
    await refreshEventRepresentatives(tx, [sourceEventId, assignedEventId]);
    return true;
  }, EVENT_MUTATION_TRANSACTION_OPTIONS);
  if (updated) invalidatePublicArticleCache();
  return updated;
}

export async function moveArticleToEvent(sourceEventId: string, articleId: string, targetEventId: string): Promise<boolean> {
  // 移动同时更新文章、重算源和目标 Event、同步公开投影及审计。
  // SQLite 响应变慢或写入等待时，这些查询可能超过 Prisma 默认的 5 秒交互事务上限，
  // 导致 P2028 并回滚整次移动；给这段必须原子提交的操作留出合理等待时间。
  const result = await db.$transaction(async (tx) => {
    const [article, target] = await Promise.all([
      tx.article.findUnique({
        where: { id: articleId },
        select: {
          id: true, eventId: true, aiStatus: true, clusterStatus: true,
          eventKey: true,
        },
      }),
      tx.event.findUnique({
        where: { id: targetEventId },
        select: { id: true, status: true },
      }),
    ]);
    if (article?.eventId !== sourceEventId || sourceEventId === targetEventId || target?.status !== 'active') return null;
    // P1-7: Event 成员必须先完成 AI，不能通过人工移动绕过技术门禁。
    if (article.aiStatus !== 'done') return null;
    await tx.article.update({
      where: { id: articleId },
      data: {
        eventId: targetEventId,
        // 普通移动只改归属，不替待复核文章完成人工复核。
        clusterStatus: isClusterReviewMutable(article) ? 'needs_review' : 'clustered',
        clusteredAt: new Date(),
        clusterError: null,
      },
    });
    await recalculateEvent(tx, sourceEventId);
    await recalculateEvent(tx, targetEventId);
    await tx.eventClusterAudit.create({
      data: {
        articleId,
        assignedEventId: targetEventId,
        candidateEventId: sourceEventId,
        actor: 'admin',
        action: 'move',
        decisionSource: 'admin',
        confidence: null,
        evidence: JSON.stringify({
          sourceEventId,
          targetEventId,
          articleEventKey: article.eventKey,
        }),
      },
    });
    await refreshEventRepresentatives(tx, [sourceEventId, targetEventId]);
    return true;
  }, EVENT_MUTATION_TRANSACTION_OPTIONS);
  if (!result) return false;
  invalidatePublicArticleCache();
  return true;
}

export async function setEventRepresentative(eventId: string, articleId: string): Promise<boolean> {
  const updated = await db.$transaction(async (tx) => {
    // Membership and eligibility must be read in the same transaction as the
    // pointer update. Otherwise a concurrent move can make the Event point at
    // an article that no longer belongs to it.
    const [event, member] = await Promise.all([
      tx.event.findUnique({ where: { id: eventId }, select: { status: true, clusterReviewStatus: true } }),
      tx.article.findFirst({
        where: { id: articleId, eventId },
        select: {
          id: true, clusterStatus: true, aiStatus: true, score: true, relevance: true,
          cleanContent: true, publishedAt: true, createdAt: true,
          source: { select: { publicEnabled: true, deletedAt: true } },
        },
      }),
    ]);
    if (event?.status !== 'active' || event.clusterReviewStatus !== 'confirmed' || !member || !isReleaseRepresentativeEligible(member)) return false;
    const releasedFrom = await releaseRepresentativeOwnership(tx, eventId, articleId);
    // 用关系条件把“仍属于该 Event”绑定到指针写入本身；若文章在读取后
    // 被移动，updateMany 不会更新代表指针，整个事务也会回滚。
    const pointerUpdate = await tx.event.updateMany({
      where: {
        id: eventId,
        status: 'active',
        clusterReviewStatus: 'confirmed',
        articles: {
          some: {
            id: articleId,
            clusterStatus: 'clustered',
            aiStatus: 'done',
            source: { is: { deletedAt: null } },
          },
        },
      },
      data: { representativeArticleId: articleId, representativeManual: true },
    });
    if (pointerUpdate.count !== 1) return false;
    await tx.eventClusterAudit.create({
      data: {
        articleId,
        assignedEventId: eventId,
        actor: 'admin',
        action: 'representative_change',
        decisionSource: 'admin',
        confidence: null,
        evidence: JSON.stringify({ representativeArticleId: articleId }),
      },
    });
    for (const releasedEventId of releasedFrom) {
      await recalculateEvent(tx, releasedEventId);
    }
    await refreshEventRepresentatives(tx, [eventId, ...releasedFrom]);
    return true;
  }, EVENT_MUTATION_TRANSACTION_OPTIONS);
  if (!updated) return false;
  invalidatePublicArticleCache();
  return true;
}

export async function mergeEvents(sourceEventId: string, targetEventId: string): Promise<boolean> {
  if (!sourceEventId || !targetEventId || sourceEventId === targetEventId) return false;
  const result = await db.$transaction(async (tx) => {
    const [source, target] = await Promise.all([
      tx.event.findUnique({ where: { id: sourceEventId }, select: { id: true, status: true, pushedAt: true, publicStatus: true, publicPublishedAt: true, publicRevokedAt: true, articles: { select: { id: true, aiStatus: true } } } }),
      tx.event.findUnique({ where: { id: targetEventId }, select: { id: true, status: true, pushedAt: true, articles: { select: { aiStatus: true } } } }),
    ]);
    if (!source || !target || source.status !== 'active' || target.status !== 'active') return false;
    if (source.articles.some((article) => article.aiStatus !== 'done')
      || target.articles.some((article) => article.aiStatus !== 'done')) return false;
    await tx.article.updateMany({ where: { eventId: sourceEventId }, data: { eventId: targetEventId } });
    for (const article of source.articles) {
      await tx.eventClusterAudit.create({
        data: {
          articleId: article.id,
          assignedEventId: targetEventId,
          candidateEventId: sourceEventId,
          actor: 'admin',
          action: 'merge',
          decisionSource: 'admin',
          confidence: null,
          evidence: JSON.stringify({ sourceEventId, targetEventId }),
        },
      });
    }
    const sourceTransition = transitionPublicLifecycle(
      {
        publicStatus: source.publicStatus ?? 'unpublished',
        publicPublishedAt: source.publicPublishedAt ?? null,
        publicRevokedAt: source.publicRevokedAt ?? null,
      },
      false,
      new Date(),
    );
    await tx.event.update({
      where: { id: sourceEventId },
      data: {
        status: 'merged',
        clusterReviewStatus: 'confirmed',
        mergedIntoId: targetEventId,
        representativeArticleId: null,
        representativeManual: false,
        articleCount: 0,
        publicStatus: sourceTransition.status,
        publicPublishedAt: sourceTransition.publishedAt,
        publicRevokedAt: sourceTransition.revokedAt,
        publicDateKey: '',
        publicSortAt: null,
      },
    });
    // P0-5: 禁止复制 pushedAt — 合并后按目标继承投递状态（由 delivery 查询血缘），不复制 pushedAt
    await recalculateEvent(tx, targetEventId);
    await refreshEventRepresentatives(tx, [targetEventId]);
    return true;
  }, EVENT_MUTATION_TRANSACTION_OPTIONS);
  if (result) {
    invalidatePublicArticleCache();
  }
  return result;
}

export async function splitEventArticles(eventId: string, articleIds: string[]): Promise<string | null> {
  const ids = [...new Set(articleIds.filter(Boolean))];
  if (ids.length === 0) return null;
  const newEventId = await db.$transaction(async (tx) => {
    const sourceEvent = await tx.event.findUnique({ where: { id: eventId }, select: { status: true } });
    if (!sourceEvent || sourceEvent.status !== 'active') return null;
    const articles = await tx.article.findMany({
      where: { id: { in: ids }, eventId },
      select: { id: true, publishedAt: true, createdAt: true, aiStatus: true, clusterStatus: true },
    });
    const total = await tx.article.count({ where: { eventId } });
    if (articles.length !== ids.length || articles.length >= total) return null;
    // P1-7: 拆分也不能把未完成 AI 的文章挂入新 Event。
    if (articles.some((article) => article.aiStatus !== 'done')) return null;
    const dates = articles.map(eventDate);
    const hasPendingReview = articles.some((article) => article.clusterStatus === 'needs_review');
    const created = await tx.event.create({
      data: {
        firstSeenAt: new Date(Math.min(...dates.map((date) => date.getTime()))),
        lastSeenAt: new Date(Math.max(...dates.map((date) => date.getTime()))),
        articleCount: articles.length,
        clusterReviewStatus: hasPendingReview ? 'pending' : 'confirmed',
        representativeArticleId: null,
      },
      select: { id: true },
    });
    await tx.article.updateMany({
      where: { id: { in: ids }, eventId },
      data: { eventId: created.id },
    });
    // 人工拆分只改归属；未复核成员继续保持待复核，不自动释放。
    for (const article of articles) {
      if (article.aiStatus === 'done') {
        await tx.article.update({
          where: { id: article.id },
          data: {
            clusterStatus: isClusterReviewMutable(article) ? 'needs_review' : 'clustered',
            clusteredAt: new Date(),
          },
        });
      }
    }
    // 先重算源 Event，释放被拆出的代表文章，再重算新 Event。
    await recalculateEvent(tx, eventId);
    await recalculateEvent(tx, created.id);
    for (const article of articles) {
      await tx.eventClusterAudit.create({
        data: {
          articleId: article.id,
          assignedEventId: created.id,
          candidateEventId: eventId,
          actor: 'admin',
          action: 'manual_create',
          decisionSource: 'admin',
          confidence: null,
          evidence: JSON.stringify({ sourceEventId: eventId, newEventId: created.id }),
        },
      });
    }
    await refreshEventRepresentatives(tx, [eventId, created.id]);
    return created.id;
  }, EVENT_MUTATION_TRANSACTION_OPTIONS);
  if (newEventId) {
    invalidatePublicArticleCache();
  }
  return newEventId;
}

/** 单次批量确认最多处理的文章数，避免长事务与超大响应。 */
export const CONFIRM_INDEPENDENT_BATCH_LIMIT = 50;

export interface ConfirmIndependentBatchFailure {
  articleId: string;
  title: string;
  reason: string;
}

export interface ConfirmIndependentBatchResult {
  total: number;
  succeeded: number;
  failed: ConfirmIndependentBatchFailure[];
}

/**
 * 批量确认单篇待复核事件为独立事件。
 *
 * 逐篇复用 confirmIndependentArticle（各自事务+审计+公开投影重算），
 * 单篇失败不影响其余；因此传多篇会拆成多个短事务，而非一个大事务。
 * 并发写由调用方 runExclusiveMutation 统一占位，这里不重复加锁。
 */
export async function confirmIndependentBatch(articleIds: string[]): Promise<ConfirmIndependentBatchResult> {
  const uniqueIds = [...new Set(articleIds)].slice(0, CONFIRM_INDEPENDENT_BATCH_LIMIT);
  const articles = uniqueIds.length > 0
    ? await db.article.findMany({
        where: { id: { in: uniqueIds } },
        select: { id: true, eventId: true, title: true },
      })
    : [];
  const byId = new Map(articles.map((article) => [article.id, article]));
  const result: ConfirmIndependentBatchResult = { total: uniqueIds.length, succeeded: 0, failed: [] };

  for (const articleId of uniqueIds) {
    const article = byId.get(articleId);
    if (!article?.eventId) {
      result.failed.push({ articleId, title: article?.title ?? '', reason: '文章不存在或未归属事件' });
      continue;
    }
    try {
      const ok = await confirmIndependentArticle(article.eventId, articleId);
      if (ok) result.succeeded += 1;
      else result.failed.push({ articleId, title: article.title, reason: '状态已变更或不符合单篇待复核条件' });
    } catch (error) {
      result.failed.push({
        articleId,
        title: article.title,
        reason: error instanceof Error ? error.message : '确认失败',
      });
    }
  }
  return result;
}
