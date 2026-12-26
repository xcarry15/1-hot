import { Prisma } from '@prisma/client'
import { db } from '@/lib/db'
import { SETTING_KEYS } from '@/lib/settings-catalog'
import { invalidatePublicArticleCache } from '@/lib/public-article-cache'
import { getPublicDateKey } from '@/lib/shared/public-date'
import { getEventReleaseBlockReason } from '@/lib/event-release-policy'
import { assertWorkerCanWrite } from '@/lib/execution-write-guard'
import {
  projectEventLifecycleToArticle,
  transitionPublicLifecycle,
  UNPUBLISHED_PROJECTION,
} from '@/lib/public-state-transition'

const PUBLIC_MIN_SCORE_KEY = SETTING_KEYS.PUBLIC_MIN_SCORE
const PUBLIC_MIN_RELEVANCE_KEY = SETTING_KEYS.PUBLIC_MIN_RELEVANCE
const PUBLIC_HIDE_ADS_KEY = SETTING_KEYS.PUBLIC_HIDE_ADS

export const PUBLIC_PUBLICATION_STATUS = {
  unpublished: 'unpublished',
  published: 'published',
  revoked: 'revoked',
} as const

export const PUBLIC_PUBLICATION_REBUILD_KEYS: ReadonlySet<string> = new Set([
  PUBLIC_MIN_SCORE_KEY,
  PUBLIC_MIN_RELEVANCE_KEY,
  PUBLIC_HIDE_ADS_KEY,
])

export type PublicPublicationDb = Pick<Prisma.TransactionClient, 'article' | 'event' | 'setting'>

type PublicPublicationConfig = {
  minScore: number
  minRelevance: number
  hideAds: boolean
}

type PublicPublicationCandidate = {
  id: string
  eventId: string | null
  clusterStatus: string
  aiStatus: string
  score: number
  relevance: number
  isAd: boolean
  publicOverride: string
  publicStatus: string
  publicPublishedAt: Date | null
  publicRevokedAt: Date | null
  publicContentUpdatedAt: Date | null
  publishedAt: Date | null
  source: {
    publicEnabled: boolean
    deletedAt: Date | null
  }
}

type PublicPublicationEvent = {
  id: string
  status: string
  representativeArticleId: string | null
  clusterReviewStatus: string
  publicStatus: string
  publicPublishedAt: Date | null
  publicRevokedAt: Date | null
  firstSeenAt: Date
}

const publicationEventSelect = {
  id: true,
  status: true,
  representativeArticleId: true,
  clusterReviewStatus: true,
  publicStatus: true,
  publicPublishedAt: true,
  publicRevokedAt: true,
  firstSeenAt: true,
} as const

async function getPublicationEventMap(
  client: PublicPublicationDb,
  articles: PublicPublicationCandidate[],
): Promise<Map<string, PublicPublicationEvent>> {
  const eventIds = [...new Set(articles.flatMap((article) => article.eventId ? [article.eventId] : []))]
  if (eventIds.length === 0) return new Map()
  const events = await client.event.findMany({
    where: { id: { in: eventIds } },
    select: publicationEventSelect,
  })
  return new Map(events.map((event) => [event.id, event]))
}

async function getPublicPublicationConfig(client: PublicPublicationDb = db): Promise<PublicPublicationConfig> {
  const [minScore, minRelevance, hideAds] = await Promise.all([
    client.setting.findUnique({ where: { key: PUBLIC_MIN_SCORE_KEY }, select: { value: true } }),
    client.setting.findUnique({ where: { key: PUBLIC_MIN_RELEVANCE_KEY }, select: { value: true } }),
    client.setting.findUnique({ where: { key: PUBLIC_HIDE_ADS_KEY }, select: { value: true } }),
  ])
  const parsedMinScore = Number(minScore?.value ?? 70)
  const parsedMinRelevance = Number(minRelevance?.value ?? 50)
  return {
    minScore: Number.isFinite(parsedMinScore) ? Math.min(100, Math.max(0, Math.round(parsedMinScore))) : 70,
    minRelevance: Number.isFinite(parsedMinRelevance) ? Math.min(100, Math.max(0, Math.round(parsedMinRelevance))) : 50,
    hideAds: hideAds?.value !== 'false',
  }
}

function getRevokeReason(article: PublicPublicationCandidate, event: PublicPublicationEvent | null, config: PublicPublicationConfig): string {
  if (!article.eventId || !event) return 'event-not-ready'
  const releaseBlock = getEventReleaseBlockReason(event, article.id, article)
  if (releaseBlock) return releaseBlock === 'ai-not-done' ? 'ai-not-done' : 'event-not-ready'
  if (!article.source.publicEnabled) return 'source-disabled'
  if (article.publicOverride === 'hidden') return 'manual-hidden'
  if (article.publicOverride === 'auto' && article.score < config.minScore) return 'score-below-threshold'
  if (article.publicOverride === 'auto' && article.relevance < config.minRelevance) return 'relevance-below-threshold'
  if (config.hideAds && article.publicOverride !== 'public' && article.isAd) return 'ad-hidden'
  return 'not-publicly-eligible'
}

function isPubliclyEligible(article: PublicPublicationCandidate, event: PublicPublicationEvent | null, config: PublicPublicationConfig): boolean {
  if (!article.eventId || !event || getEventReleaseBlockReason(event, article.id, article)) return false
  if (!article.source.publicEnabled) return false
  if (article.publicOverride !== 'public' && article.publicOverride !== 'auto') return false
  if (article.publicOverride === 'auto' && article.score < config.minScore) return false
  if (article.publicOverride === 'auto' && article.relevance < config.minRelevance) return false
  if (config.hideAds && article.publicOverride !== 'public' && article.isAd) return false
  return true
}

async function syncCandidate(
  article: PublicPublicationCandidate,
  config: PublicPublicationConfig,
  client: PublicPublicationDb = db,
  options: { contentChanged?: boolean } = {},
  prefetchedEvent?: PublicPublicationEvent | null,
): Promise<void> {
  const now = new Date()
  const wasPublished = article.publicStatus === PUBLIC_PUBLICATION_STATUS.published

  const event: PublicPublicationEvent | null = prefetchedEvent !== undefined
    ? prefetchedEvent
    : article.eventId ? await client.event.findUnique({
    where: { id: article.eventId },
    select: publicationEventSelect,
  }) : null
  const published = isPubliclyEligible(article, event, config)
  const isRepresentative = event?.representativeArticleId === article.id

  if (article.eventId && event && isRepresentative) {
    const eventTransition = transitionPublicLifecycle(event, published, now)
    await client.event.update({
      where: { id: article.eventId },
      data: {
        publicStatus: eventTransition.status,
        publicPublishedAt: eventTransition.publishedAt,
        publicRevokedAt: eventTransition.revokedAt,
        publicDateKey: published ? getPublicDateKey(article.publishedAt ?? event.firstSeenAt) : '',
        publicSortAt: published ? article.publishedAt ?? event.firstSeenAt : null,
      },
    })
    const articleTransition = projectEventLifecycleToArticle(eventTransition, article, now)
    await client.article.update({
      where: { id: article.id },
      data: {
        publicStatus: articleTransition.status,
        publicPublishedAt: articleTransition.publishedAt,
        publicRevokedAt: articleTransition.revokedAt,
        publicPublicationReason: published ? 'eligible' : getRevokeReason(article, event, config),
        publicPublicationEvaluatedAt: now,
        publicContentUpdatedAt: published && (options.contentChanged || !wasPublished || article.publicContentUpdatedAt === null)
          ? now
          : article.publicContentUpdatedAt,
      },
    })
    return
  }

  await client.article.update({
    where: { id: article.id },
    data: {
      publicStatus: UNPUBLISHED_PROJECTION.status,
      publicPublishedAt: UNPUBLISHED_PROJECTION.publishedAt,
      publicRevokedAt: UNPUBLISHED_PROJECTION.revokedAt,
      publicPublicationReason: 'not-event-representative',
      publicPublicationEvaluatedAt: now,
      publicContentUpdatedAt: null,
    },
  })
}

const publicationSelect = {
  id: true,
  eventId: true,
  clusterStatus: true,
  aiStatus: true,
  score: true,
  relevance: true,
  isAd: true,
  publicOverride: true,
  publicStatus: true,
  publicPublishedAt: true,
  publicRevokedAt: true,
  publicContentUpdatedAt: true,
  publishedAt: true,
  source: { select: { publicEnabled: true, deletedAt: true } },
} as const

const PUBLICATION_REBUILD_BATCH_SIZE = 100

export async function refreshPublicPublication(
  articleId: string,
  client: PublicPublicationDb = db,
  options: { contentChanged?: boolean } = {},
): Promise<boolean> {
  const article = await client.article.findUnique({ where: { id: articleId }, select: publicationSelect })
  if (!article || !article.source) return false
  const config = await getPublicPublicationConfig(client)
  await syncCandidate(article, config, client, options)
  if (client === db) invalidatePublicArticleCache()
  return true
}

export async function refreshEventPublicPublication(
  eventId: string,
  client: PublicPublicationDb = db,
  options: { contentChanged?: boolean } = {},
): Promise<boolean> {
  const event = await client.event.findUnique({ where: { id: eventId }, select: { representativeArticleId: true } })
  await client.article.updateMany({
    where: { eventId, ...(event?.representativeArticleId ? { id: { not: event.representativeArticleId } } : {}) },
    data: {
      publicStatus: PUBLIC_PUBLICATION_STATUS.unpublished,
      publicPublishedAt: null,
      publicRevokedAt: null,
      publicPublicationReason: 'not-event-representative',
      publicPublicationEvaluatedAt: new Date(),
      publicContentUpdatedAt: null,
    },
  })
  if (!event?.representativeArticleId) {
    const current = await client.event.findUnique({
      where: { id: eventId },
      select: { publicStatus: true, publicPublishedAt: true, publicRevokedAt: true },
    })
    if (!current) return false
    const transition = transitionPublicLifecycle(current, false, new Date())
    await client.event.update({
      where: { id: eventId },
      data: {
        publicStatus: transition.status,
        publicPublishedAt: transition.publishedAt,
        publicRevokedAt: transition.revokedAt,
        publicDateKey: '',
        publicSortAt: null,
      },
    })
    return false
  }
  return refreshPublicPublication(event.representativeArticleId, client, options)
}

export async function refreshPublicPublicationsForSource(
  sourceId: string,
  client: PublicPublicationDb = db,
): Promise<number> {
  // 单篇/事务内调用保留同一事务语义；来源管理的全库同步走下面的分批路径，
  // 避免一个来源积累大量文章后长期占用 SQLite 写锁。
  if (client !== db) return refreshPublicPublicationsForSourceWithClient(sourceId, client)

  const config = await getPublicPublicationConfig(db)
  let cursor: string | undefined
  let refreshed = 0
  while (true) {
    const articles = await db.article.findMany({
      where: {
        sourceId,
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: publicationSelect,
      orderBy: { id: 'asc' },
      take: PUBLICATION_REBUILD_BATCH_SIZE,
    })
    if (articles.length === 0) break

    await db.$transaction(async (tx) => {
      const eventMap = await getPublicationEventMap(tx, articles)
      for (const article of articles) {
        await syncCandidate(article, config, tx, {}, article.eventId ? eventMap.get(article.eventId) ?? null : null)
      }
    }, { maxWait: 10_000, timeout: 10_000 })
    refreshed += articles.length
    invalidatePublicArticleCache()
    cursor = articles[articles.length - 1]!.id
  }
  invalidatePublicArticleCache()
  return refreshed
}

async function refreshPublicPublicationsForSourceWithClient(
  sourceId: string,
  client: PublicPublicationDb,
): Promise<number> {
  const articles = await client.article.findMany({
    where: { sourceId },
    select: publicationSelect,
  })
  if (articles.length === 0) return 0
  const [config, eventMap] = await Promise.all([
    getPublicPublicationConfig(client),
    getPublicationEventMap(client, articles),
  ])
  for (const article of articles) {
    await syncCandidate(article, config, client, {}, article.eventId ? eventMap.get(article.eventId) ?? null : null)
  }
  return articles.length
}

/**
 * 规则调整后的全量公开状态同步。每批独立短事务，避免 SQLite 在大库上被
 * 一次性事务锁住；任一批失败时调用方保留重建标记并从头幂等重试。
 */
export async function rebuildPublicPublicationSnapshotInBatches(
  options: { contentChanged?: boolean } = {},
  signal?: AbortSignal,
): Promise<number> {
  await assertWorkerCanWrite(signal)
  const config = await getPublicPublicationConfig(db)
  let cursor: string | undefined
  let rebuilt = 0

  while (true) {
    await assertWorkerCanWrite(signal)
    const articles = await db.article.findMany({
      where: cursor ? { id: { gt: cursor } } : undefined,
      select: publicationSelect,
      orderBy: { id: 'asc' },
      take: PUBLICATION_REBUILD_BATCH_SIZE,
    })
    if (articles.length === 0) break
    await assertWorkerCanWrite(signal)

    await db.$transaction(async (tx) => {
      await assertWorkerCanWrite(signal)
      const eventMap = await getPublicationEventMap(tx, articles)
      for (const article of articles) {
        await syncCandidate(
          article,
          config,
          tx,
          options,
          article.eventId ? eventMap.get(article.eventId) ?? null : null,
        )
      }
      await assertWorkerCanWrite(signal)
    }, { maxWait: 10_000, timeout: 10_000 })

    invalidatePublicArticleCache()
    rebuilt += articles.length
    cursor = articles[articles.length - 1]!.id
  }
  invalidatePublicArticleCache()
  return rebuilt
}
