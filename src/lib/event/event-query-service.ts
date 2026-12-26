import { db } from '@/lib/db';
import { normalizeBrandList, splitBrands } from '@/lib/shared/article-codecs';
import { compareArticleTime, sharedBrands } from '@/lib/event/event-representative';
import { getPushTargetStates } from '@/lib/push/delivery';

const SAME_BRAND_CANDIDATE_TAKE = 30;
const SAME_BRAND_CANDIDATE_WINDOW_DAYS = 30;
const MAX_EVENT_DETAIL_ARTICLES = 400;

const eventArticleSelect = {
  id: true,
  title: true,
  url: true,
  eventKey: true,
  score: true,
  relevance: true,
  eventScore: true,
  contentScore: true,
  aiConfidence: true,
  aiStatus: true,
  publicStatus: true,
  publicOverride: true,
  isAd: true,
  brand: true,
  category: true,
  clusterStatus: true,
  publishedAt: true,
  createdAt: true,
  source: { select: { name: true, type: true, publicEnabled: true, deletedAt: true } },
} as const;

export async function getEventArticles(eventId: string, articleId?: string) {
  const event = await db.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      status: true,
      clusterReviewStatus: true,
      representativeArticleId: true,
      representativeManual: true,
      articleCount: true,
      publicStatus: true,
      pushedAt: true,
      firstSeenAt: true,
      lastSeenAt: true,
      articles: {
        orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        take: MAX_EVENT_DETAIL_ARTICLES,
        select: eventArticleSelect,
      },
      assignedAudits: {
        ...(articleId ? { where: { articleId } } : {}),
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          id: true,
          articleId: true,
          candidateEventId: true,
          actor: true,
          action: true,
          decisionSource: true,
          confidence: true,
          evidence: true,
          createdAt: true,
          candidateEvent: {
            select: {
              id: true,
              status: true,
              articleCount: true,
              publicStatus: true,
              pushedAt: true,
              representativeArticle: {
                select: {
                  title: true,
                  eventKey: true,
                  score: true,
                  brand: true,
                  publishedAt: true,
                  createdAt: true,
                  source: { select: { name: true, type: true, publicEnabled: true, deletedAt: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!event) return null;
  let articles = event.articles;
  // 截断列表始终补齐打开文章和代表文章，不能让旧代表在排序后消失。
  for (const pinnedId of new Set([articleId, event.representativeArticleId])) {
    if (!pinnedId || articles.some((article) => article.id === pinnedId)) continue;
    const pinnedArticle = await db.article.findFirst({
      where: { id: pinnedId, eventId },
      select: eventArticleSelect,
    });
    if (pinnedArticle) articles = [...articles, pinnedArticle];
  }
  const eventData = event;
  const articlePushStatuses = new Map<string, ArticlePushStatus>();
  const pushTargetStates = await getPushTargetStates(eventId);
  const currentRepresentativeStatus = getPushStatusFromTargetStates(pushTargetStates);
  if (event.representativeArticleId) {
    // 当前启用目标没有任何投递记录时也必须覆盖历史 PushLog 状态，
    // 否则旧目标的“已推送”会错误地残留在详情页。
    articlePushStatuses.set(event.representativeArticleId, currentRepresentativeStatus);
  }
  const parsedAudits = event.assignedAudits.map((audit) => ({ ...audit, evidence: parseAuditEvidence(audit.evidence) }));
  const focusArticle = articles.find((article) => article.id === articleId)
    ?? articles.find((article) => article.id === event.representativeArticleId)
    ?? articles[0];
  const focusArticleId = articleId ?? focusArticle?.id;
  // 候选关联区域展示的是当前文章审计中选中的候选 Event 代表文章；
  // 同品牌区域是更宽的召回，必须排除已经在候选关联展示的 Event，避免同一文章跨区重复。
  const displayedCandidateEventId = parsedAudits.find((audit) => (
    audit.articleId === focusArticleId
    && audit.actor === 'system'
    && (audit.action === 'create' || audit.action === 'fallback_create')
    && audit.candidateEventId !== null
    && audit.candidateEventId !== event.id
    && audit.candidateEvent?.status === 'active'
    && audit.candidateEvent.representativeArticle !== null
  ))?.candidateEventId ?? null;
  const brandCandidates = focusArticle
    ? await getSameBrandCandidates(
        eventId,
        focusArticle.brand,
        displayedCandidateEventId ? [displayedCandidateEventId] : [],
      )
    : [];
  const candidateIds = [...new Set(parsedAudits.flatMap((audit) => {
    const candidates = audit.evidence.candidates;
    if (!Array.isArray(candidates)) return [];
    return candidates.flatMap((candidate) => {
      if (!candidate || typeof candidate !== 'object') return [];
      const id = (candidate as { candidateEventId?: unknown }).candidateEventId;
      return typeof id === 'string' ? [id] : [];
    });
  }))];
  const candidateEvents = candidateIds.length === 0 ? [] : await db.event.findMany({
    where: { id: { in: candidateIds } },
    select: {
      id: true,
      status: true,
      articleCount: true,
      publicStatus: true,
      pushedAt: true,
      representativeArticle: {
        select: {
          title: true,
          eventKey: true,
          score: true,
          brand: true,
          publishedAt: true,
          createdAt: true,
          source: { select: { name: true, type: true, publicEnabled: true, deletedAt: true } },
        },
      },
    },
  });
  const validCandidates = new Map(candidateEvents
    .filter((candidate) => candidate.status === 'active' && candidate.representativeArticle !== null)
    .map((candidate) => [candidate.id, candidate]));
  const candidateTitles = new Map(candidateEvents.map((candidate) => [candidate.id, candidate.representativeArticle?.title ?? '']));
  const normalizedAudits = parsedAudits.map((audit) => {
    const rawCandidates = Array.isArray(audit.evidence.candidates)
      ? audit.evidence.candidates.filter((candidate): candidate is Record<string, unknown> => {
          if (!candidate || typeof candidate !== 'object') return false;
          const candidateId = (candidate as { candidateEventId?: unknown }).candidateEventId;
          return typeof candidateId === 'string' && candidateId !== event.id && validCandidates.has(candidateId);
        })
      : [];
    const requestedSelected = typeof audit.evidence.selectedCandidateEventId === 'string'
      ? audit.evidence.selectedCandidateEventId
      : '';
    const selectedId = rawCandidates.some((candidate) => candidate.candidateEventId === requestedSelected)
      ? requestedSelected
      : typeof rawCandidates[0]?.candidateEventId === 'string'
        ? rawCandidates[0].candidateEventId as string
        : null;
    const candidateEvent = audit.candidateEventId ? validCandidates.get(audit.candidateEventId) ?? null : null;
    return {
      ...audit,
      candidateEvent: candidateEvent ? {
        ...candidateEvent,
        pushedAt: candidateEvent.pushedAt?.toISOString() ?? null,
        representativeArticle: candidateEvent.representativeArticle ? {
          ...candidateEvent.representativeArticle,
          publishedAt: candidateEvent.representativeArticle.publishedAt?.toISOString() ?? null,
          createdAt: candidateEvent.representativeArticle.createdAt.toISOString(),
          source: {
            name: candidateEvent.representativeArticle.source.name,
            type: candidateEvent.representativeArticle.source.type,
            publicEnabled: candidateEvent.representativeArticle.source.publicEnabled,
            deleted: candidateEvent.representativeArticle.source.deletedAt !== null,
          },
        } : null,
      } : null,
      evidence: {
        ...audit.evidence,
        selectedCandidateEventId: selectedId,
        ...(Array.isArray(audit.evidence.candidates) ? {
          candidates: rawCandidates.map((candidate) => {
            const id = typeof candidate.candidateEventId === 'string' ? candidate.candidateEventId : '';
            return { ...candidate, candidateTitle: candidateTitles.get(id) || '', valid: true };
          }),
        } : {}),
      },
      createdAt: audit.createdAt.toISOString(),
    };
  });
  return {
    ...eventData,
    hasMoreArticles: event.articleCount > articles.length,
    pushedAt: event.pushedAt?.toISOString() ?? null,
    firstSeenAt: event.firstSeenAt.toISOString(),
    lastSeenAt: event.lastSeenAt.toISOString(),
    recommendedCandidateEventId: displayedCandidateEventId,
    pushTargetStates: pushTargetStates.map((s) => ({
      webhookRemark: s.webhookRemark,
      latestStatus: s.latestStatus,
      latestCreatedAt: s.latestCreatedAt?.toISOString() ?? null,
      latestError: s.latestError,
      latestRepresentativeArticleId: s.latestRepresentativeArticleId ?? null,
    })),
    audits: normalizedAudits,
    articles: articles.map((article) => ({
      ...article,
      pushStatus: articlePushStatuses.get(article.id) ?? 'none',
      source: {
        name: article.source.name,
        type: article.source.type,
        publicEnabled: article.source.publicEnabled,
        deleted: article.source.deletedAt !== null,
      },
      publishedAt: article.publishedAt?.toISOString() ?? null,
      createdAt: article.createdAt.toISOString(),
    })),
    brandCandidates,
  };
}

function parseAuditEvidence(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

type ArticlePushStatus = 'success' | 'partial' | 'failure' | 'sending' | 'none';

function getPushStatusFromTargetStates(targets: Array<{ latestStatus: string }>): ArticlePushStatus {
  const latest = targets.filter((target) => target.latestStatus !== 'never_attempted');
  if (latest.length === 0) return 'none';
  if (latest.some((target) => target.latestStatus === 'sending')) return 'sending';
  const successCount = latest.filter((target) => target.latestStatus === 'success').length;
  if (successCount === latest.length) return 'success';
  if (successCount > 0) return 'partial';
  return 'failure';
}


/**
 * 查询正文抽屉中的同品牌候选文章，查询规则集中在 Event 查询层。
 * excludedEventIds 用于排除已在“候选关联”区域展示的候选 Event，保证两个区域互斥。
 */
export async function getSameBrandCandidates(
  eventId: string,
  brand: string,
  excludedEventIds: readonly string[] = [],
) {
  const brands = splitBrands(brand);
  if (brands.length === 0) return [];

  const cutoff = new Date(Date.now() - SAME_BRAND_CANDIDATE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const timeWindow = {
    OR: [
      { publishedAt: { gte: cutoff } },
      { publishedAt: null, createdAt: { gte: cutoff } },
    ],
  };
  const excludedEvents = [...new Set([eventId, ...excludedEventIds].filter(Boolean))];
  const baseWhere = {
    eventId: { notIn: excludedEvents },
    aiStatus: 'done',
    event: { is: { status: 'active' } },
    source: { deletedAt: null },
  } as const;
  const select = {
    id: true,
    eventId: true,
    title: true,
    url: true,
    eventKey: true,
    score: true,
    relevance: true,
    brand: true,
    publicStatus: true,
    publishedAt: true,
    createdAt: true,
    source: { select: { name: true, type: true, publicEnabled: true, deletedAt: true } },
    event: { select: { pushedAt: true, representativeArticleId: true } },
  } as const;

  // 统一按规范化品牌 token 召回，不依赖原始 JSON 字符串等值；再用 sharedBrands 精确过滤。
  const normalizedBrands = normalizeBrandList(brand);
  const broad = normalizedBrands.length === 0 ? [] : await db.article.findMany({
    where: {
      ...baseWhere,
      AND: [
        timeWindow,
        { OR: normalizedBrands.map((item) => ({ brand: { contains: item } })) },
      ],
    },
    orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
    take: SAME_BRAND_CANDIDATE_TAKE * 4,
    select,
  });
  const candidates = broad
    .filter((article, index, all) => all.findIndex((item) => item.id === article.id) === index)
    .map((article) => ({
      ...article,
      matchedBrands: sharedBrands(brand, article.brand),
    }))
    .filter((article) => article.matchedBrands.length > 0)
    .sort(compareArticleTime)
    .slice(0, SAME_BRAND_CANDIDATE_TAKE);

  return candidates.map(({ event, source, ...article }) => ({
    ...article,
    eventPushedAt: event?.pushedAt?.toISOString() ?? null,
    isEventRepresentative: event?.representativeArticleId === article.id,
    source: {
      name: source.name,
      type: source.type,
      publicEnabled: source.publicEnabled,
      deleted: source.deletedAt !== null,
    },
    publishedAt: article.publishedAt?.toISOString() ?? null,
    createdAt: article.createdAt.toISOString(),
  }));
}

export async function searchActiveEvents(query: string, excludeEventId?: string) {
  const term = query.trim();
  const events = await db.event.findMany({
    where: {
      status: 'active',
      ...(excludeEventId ? { id: { not: excludeEventId } } : {}),
      ...(term ? {
        OR: [
          { id: { contains: term } },
          { representativeArticle: { is: { title: { contains: term } } } },
          { articles: { some: { OR: [
            { title: { contains: term } },
            { brand: { contains: term } },
            { eventKey: { contains: term } },
          ] } } },
        ],
      } : { lastSeenAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }),
    },
    orderBy: { lastSeenAt: 'desc' },
    take: 20,
    select: {
      id: true,
      articleCount: true,
      lastSeenAt: true,
      clusterReviewStatus: true,
      publicStatus: true,
      pushedAt: true,
      representativeArticle: {
        select: {
          title: true,
          eventKey: true,
          score: true,
          relevance: true,
          publishedAt: true,
          source: { select: { name: true } },
        },
      },
    },
  });
  return events.map((event) => ({
    ...event,
    lastSeenAt: event.lastSeenAt.toISOString(),
    pushedAt: event.pushedAt?.toISOString() ?? null,
    representativeArticle: event.representativeArticle ? {
      ...event.representativeArticle,
      publishedAt: event.representativeArticle.publishedAt?.toISOString() ?? null,
    } : null,
  }));
}
