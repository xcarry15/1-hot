import type { Prisma } from '@prisma/client';
import { isRepresentativeEligible as isReleaseRepresentativeEligible } from '@/lib/event-release-policy';
import { refreshEventPublicPublication } from '@/lib/public-publication-service';
import { transitionPublicLifecycle } from '@/lib/public-state-transition';
import {
  deriveEventClusterReviewStatus,
  eventDate,
  selectRepresentativeCandidate,
} from '@/lib/event/event-representative';

type EventTransaction = Prisma.TransactionClient;

async function chooseRepresentative(client: EventTransaction, eventId: string): Promise<{ id: string | null; manual: boolean }> {
  const event = await client.event.findUnique({
    where: { id: eventId },
    select: { representativeArticleId: true, representativeManual: true },
  });
  if (!event) return { id: null, manual: false };
  if (event.representativeManual && event.representativeArticleId) {
    const manual = await client.article.findFirst({
      where: { id: event.representativeArticleId, eventId },
      select: {
        id: true, clusterStatus: true, aiStatus: true, score: true, relevance: true,
        cleanContent: true, publishedAt: true, createdAt: true,
        source: { select: { publicEnabled: true, deletedAt: true } },
      },
    });
    if (manual && isReleaseRepresentativeEligible(manual)) return { id: manual.id, manual: true };
  }
  const articles = await client.article.findMany({
    where: { eventId },
    select: {
      id: true,
      clusterStatus: true,
      aiStatus: true,
      score: true,
      relevance: true,
      isAd: true,
      cleanContent: true,
      publishedAt: true,
      createdAt: true,
      source: { select: { publicEnabled: true, deletedAt: true } },
    },
  });
  return { id: selectRepresentativeCandidate(articles), manual: false };
}

/**
 * representativeArticleId 是跨 Event 唯一的所有权指针。
 * 文章移动/拆分或并发重算期间，旧 Event 可能短暂保留旧指针；
 * 设置新代表前先释放其他 Event 的过期占用，避免 P2002 阻断整批聚类。
 */
export async function releaseRepresentativeOwnership(
  client: EventTransaction,
  eventId: string,
  articleId: string,
): Promise<string[]> {
  const affected = (await client.event.findMany({
    where: {
      representativeArticleId: articleId,
      id: { not: eventId },
    },
    select: { id: true },
  })) ?? [];
  if (affected.length === 0) return [];
  await client.event.updateMany({
    where: {
      id: { in: affected.map((event) => event.id) },
      representativeArticleId: articleId,
    },
    data: {
      representativeArticleId: null,
      representativeManual: false,
    },
  });
  for (const event of affected) {
    await client.eventClusterAudit.create({
      data: {
        articleId,
        assignedEventId: eventId,
        candidateEventId: event.id,
        actor: 'system',
        action: 'representative_release',
        decisionSource: 'rule',
        confidence: null,
        evidence: JSON.stringify({ releasedFromEventId: event.id, nextEventId: eventId }),
      },
    });
  }
  return affected.map((event) => event.id);
}

export async function recalculateEvent(
  client: EventTransaction,
  eventId: string,
  visited: Set<string> = new Set(),
): Promise<void> {
  if (visited.has(eventId)) return;
  visited.add(eventId);
  const articles = await client.article.findMany({
    where: { eventId },
    select: { id: true, publishedAt: true, createdAt: true, clusterStatus: true },
  });
  if (articles.length === 0) {
    const currentEvent = await client.event.findUnique({
      where: { id: eventId },
      select: {
        status: true,
        publicStatus: true,
        publicPublishedAt: true,
        publicRevokedAt: true,
      },
    });
    const transition = transitionPublicLifecycle(
      {
        publicStatus: currentEvent?.publicStatus ?? 'unpublished',
        publicPublishedAt: currentEvent?.publicPublishedAt ?? null,
        publicRevokedAt: currentEvent?.publicRevokedAt ?? null,
      },
      false,
      new Date(),
    );
    const preserveMerged = currentEvent?.status === 'merged';
    await client.event.update({
      where: { id: eventId },
      data: {
        status: preserveMerged ? 'merged' : 'archived',
        archivedAt: preserveMerged ? undefined : new Date(),
        clusterReviewStatus: 'confirmed',
        representativeArticleId: null,
        representativeManual: false,
        articleCount: 0,
        publicStatus: transition.status,
        publicPublishedAt: transition.publishedAt,
        publicRevokedAt: transition.revokedAt,
        publicDateKey: '',
        publicSortAt: null,
      },
    });
    return;
  }
  const dates = articles.map(eventDate);
  const clusterReviewStatus = deriveEventClusterReviewStatus(articles.map((article) => article.clusterStatus));
  const representative = clusterReviewStatus === 'confirmed'
    ? await chooseRepresentative(client, eventId)
    : { id: null, manual: false };
  const releasedFrom = representative.id
    ? await releaseRepresentativeOwnership(client, eventId, representative.id)
    : [];
  await client.event.update({
    where: { id: eventId },
    data: {
      status: 'active',
      archivedAt: null,
      clusterReviewStatus,
      articleCount: articles.length,
      firstSeenAt: new Date(Math.min(...dates.map((date) => date.getTime()))),
      lastSeenAt: new Date(Math.max(...dates.map((date) => date.getTime()))),
      representativeArticleId: representative.id,
      representativeManual: representative.manual,
    },
  });
  for (const releasedEventId of releasedFrom) {
    if (releasedEventId === eventId || visited.has(releasedEventId)) continue;
    await recalculateEvent(client, releasedEventId, visited);
    await refreshEventPublicPublication(releasedEventId, client);
  }
}

export async function recalculateEventsInTransaction(
  client: EventTransaction,
  eventIds: string[],
): Promise<void> {
  for (const eventId of [...new Set(eventIds.filter(Boolean))]) {
    await recalculateEvent(client, eventId);
  }
}

export interface ArticleDeletionEventResult {
  eventExists: boolean;
  pushLogsDeleted: number;
  representativeArticleId: string | null;
}

export async function reconcileEventAfterArticleDeletionInTransaction(
  client: EventTransaction,
  eventId: string,
): Promise<ArticleDeletionEventResult> {
  const event = await client.event.findUnique({
    where: { id: eventId },
    select: { id: true, status: true, publicStatus: true, publicPublishedAt: true, publicRevokedAt: true },
  });
  if (!event) return { eventExists: false, pushLogsDeleted: 0, representativeArticleId: null };

  const articleCount = await client.article.count({ where: { eventId } });
  if (articleCount === 0) {
    // Event 保留为归档记录，PushLog/PushDelivery 才能继续承担历史审计职责。
    const current = event;
    const transition = transitionPublicLifecycle(
      {
        publicStatus: current?.publicStatus ?? 'unpublished',
        publicPublishedAt: current?.publicPublishedAt ?? null,
        publicRevokedAt: current?.publicRevokedAt ?? null,
      },
      false,
      new Date(),
    );
    await client.event.update({
      where: { id: eventId },
      data: {
        status: current?.status === 'merged' ? 'merged' : 'archived',
        archivedAt: current?.status === 'merged' ? undefined : new Date(),
        clusterReviewStatus: 'confirmed',
        representativeArticleId: null,
        representativeManual: false,
        articleCount: 0,
        publicStatus: transition.status,
        publicPublishedAt: transition.publishedAt,
        publicRevokedAt: transition.revokedAt,
        publicDateKey: '',
        publicSortAt: null,
        nextPushRetryAt: null,
        pushRetryCount: 0,
        pushBlockedReason: '',
        pushBlockedAt: null,
        pushBlockedBy: '',
      },
    });
    return { eventExists: true, pushLogsDeleted: 0, representativeArticleId: null };
  }

  await recalculateEvent(client, eventId);
  const updated = await client.event.findUnique({
    where: { id: eventId },
    select: { representativeArticleId: true },
  });
  return { eventExists: true, pushLogsDeleted: 0, representativeArticleId: updated?.representativeArticleId ?? null };
}
