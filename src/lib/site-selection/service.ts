import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { readPushSettings } from '@/lib/push/policy';
import { getWebhookConfigs } from '@/lib/settings';
import { getPublicDateKey } from '@/lib/shared/public-date';
import type { SiteValueBacktestResult, SiteValueCandidate, SiteValueCandidateResult } from '@/contracts/site-selection';
import { runSiteValueBacktest, type SiteValueBacktestRow } from './backtest';
import { evaluateSiteValue } from './evaluate';
import { buildSiteValueInputFromArticle, buildSiteValueInputFromSnapshot } from './input';
import { hasSiteValueSupplementSafety, isSiteValueAutoEligible } from './policy';
import { parseSiteValueAssessment } from './persist';

const DETAIL_BATCH_SIZE = 40;
const CANDIDATE_ID_LIMIT = 500;

const eventArticleSelect = {
  id: true,
  title: true,
  cleanContent: true,
  brand: true,
  eventSubjects: true,
  eventAction: true,
  eventObject: true,
  summary: true,
  keyPoints: true,
  category: true,
  aiConfidence: true,
  eventScore: true,
  contentScore: true,
  relevance: true,
  isAd: true,
  adProbability: true,
  score: true,
  publicStatus: true,
  aiStatus: true,
  clusterStatus: true,
  technicalIgnoredAt: true,
  technicalIgnoredStages: true,
  siteValueRecommend: true,
  siteValueAutoRecommend: true,
  siteValueVersion: true,
  siteValueAssessment: true,
  aiSnapshot: true,
  publishedAt: true,
  createdAt: true,
  source: { select: { name: true, publicEnabled: true, deletedAt: true } },
} as const;

const eventSelect = {
  id: true,
  status: true,
  clusterReviewStatus: true,
  publicStatus: true,
  publicDateKey: true,
  publicPublishedAt: true,
  pushedAt: true,
  pushBlockedReason: true,
  pushRetryCount: true,
  siteValueRecommend: true,
  siteValueAutoRecommend: true,
  createdAt: true,
  representativeArticleId: true,
  representativeArticle: { select: eventArticleSelect },
} as const;

type EventWithArticle = Prisma.EventGetPayload<{ select: typeof eventSelect }>;

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

function dateKeyStartMs(dateKey: string): number {
  return Date.parse(`${dateKey}T00:00:00+08:00`);
}

export function normalizeSiteValueDays(value: unknown, allowed?: readonly number[]): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 60) return 30;
  if (allowed && !allowed.includes(parsed)) return 30;
  return parsed;
}

function isEligibleArticle(article: EventWithArticle['representativeArticle']): boolean {
  if (!article || article.aiStatus !== 'done' || article.clusterStatus !== 'clustered') return false;
  if (!article.source.publicEnabled || article.source.deletedAt !== null) return false;
  if (article.technicalIgnoredAt !== null && (!article.technicalIgnoredStages || article.technicalIgnoredStages.split('|').includes('push'))) {
    return false;
  }
  return true;
}

function toBacktestRow(event: EventWithArticle, manualPush: boolean, inPublicUniverse: boolean): SiteValueBacktestRow | null {
  const article = event.representativeArticle;
  if (!article) return null;
  const { input, snapshotFallback } = buildSiteValueInputFromSnapshot(article);
  return {
    eventId: event.id,
    articleId: article.id,
    title: article.title,
    sourceName: article.source.name,
    publicDateKey: event.publicDateKey,
    score: article.score,
    relevance: article.relevance,
    isAd: article.isAd,
    eligible: isEligibleArticle(article),
    inPublicUniverse,
    manualPush,
    snapshotFallback,
    assessment: evaluateSiteValue(input),
  };
}

/**
 * 按 ID 分批加载正文并立即映射为轻量结果；每批最多 DETAIL_BATCH_SIZE 条，
 * 避免回测/候选把整个窗口的正文同时留在内存里。
 */
async function mapEventsByIds<T>(ids: string[], mapper: (event: EventWithArticle) => T | null): Promise<T[]> {
  const results: T[] = [];
  for (let offset = 0; offset < ids.length; offset += DETAIL_BATCH_SIZE) {
    const chunk = ids.slice(offset, offset + DETAIL_BATCH_SIZE);
    const rows = await db.event.findMany({
      where: { id: { in: chunk } },
      select: eventSelect,
    });
    for (const row of rows) {
      const mapped = mapper(row);
      if (mapped !== null) results.push(mapped);
    }
  }
  return results;
}

async function loadPublicEventIds(startDate: string, endDate: string): Promise<string[]> {
  const events = await db.event.findMany({
    where: {
      status: 'active',
      clusterReviewStatus: 'confirmed',
      publicStatus: 'published',
      publicDateKey: { gte: startDate, lte: endDate },
      representativeArticleId: { not: null },
      representativeArticle: {
        is: {
          aiStatus: 'done',
          clusterStatus: 'clustered',
          source: { is: { publicEnabled: true, deletedAt: null } },
        },
      },
    },
    select: { id: true },
  });
  return events.map((event) => event.id);
}

async function countEnabledTargets(): Promise<number> {
  try {
    const configs = await getWebhookConfigs();
    return configs.filter((config) => config.enabled && config.url.trim() !== '').length;
  } catch {
    return 0;
  }
}

export async function loadSiteValueBacktest(options: { days?: unknown } = {}): Promise<SiteValueBacktestResult> {
  const days = normalizeSiteValueDays(options.days);
  const today = getPublicDateKey(Date.now());
  const endDate = shiftDateKey(today, -1);
  const startDate = shiftDateKey(endDate, -(days - 1));
  const startMs = dateKeyStartMs(startDate);
  const endMs = dateKeyStartMs(shiftDateKey(endDate, 1));

  const [universeIds, manualDeliveries, targetCount, pushSettings] = await Promise.all([
    loadPublicEventIds(startDate, endDate),
    db.pushDelivery.findMany({
      where: {
        mode: 'manual_force',
        status: 'succeeded',
        sentAt: { gte: new Date(startMs), lt: new Date(endMs) },
      },
      select: { eventId: true },
    }),
    countEnabledTargets(),
    readPushSettings(),
  ]);
  // 只取成功且发送时间落在北京完整日窗口的记录；多目标成功按 Event 去重，排除失败/未发/跨窗。
  const manualIds = new Set(manualDeliveries.map((row) => row.eventId));
  const universeIdSet = new Set(universeIds);
  const allIds = [...new Set([...universeIds, ...manualIds])];
  const rows = await mapEventsByIds(allIds, (event) => (
    toBacktestRow(event, manualIds.has(event.id), universeIdSet.has(event.id))
  ));
  return runSiteValueBacktest(rows, {
    windowDays: days,
    windowStart: startDate,
    windowEnd: endDate,
    targetCount,
    baseMinScore: pushSettings.minScore,
    baseMinRelevance: pushSettings.minRelevance,
    simpleDropMinScore: Math.max(0, pushSettings.minScore - 5),
    simpleDropMinRelevance: pushSettings.minRelevance,
  });
}

export async function loadSiteValueCandidates(options: { days?: unknown; limit?: unknown } = {}): Promise<SiteValueCandidateResult> {
  const days = normalizeSiteValueDays(options.days);
  const parsedLimit = Number(options.limit);
  const displayLimit = Number.isInteger(parsedLimit) && parsedLimit > 0 && parsedLimit <= 100 ? parsedLimit : 50;
  const today = getPublicDateKey(Date.now());
  const startDate = shiftDateKey(today, -(days - 1));
  const [settings, refs] = await Promise.all([
    readPushSettings(),
    db.event.findMany({
      where: {
        status: 'active',
        clusterReviewStatus: 'confirmed',
        publicStatus: 'published',
        publicDateKey: { gte: startDate, lte: today },
        pushedAt: null,
        // 部分成功（任一目标已成功）或已有历史成功发送记录的事件不属于人工补推候选；
        // 仅失败/待重试记录不在此列，保留正常失败重试展示。
        deliveries: { none: { status: 'succeeded' } },
        pushLogs: { none: { status: 'success' } },
        representativeArticleId: { not: null },
        representativeArticle: {
          is: {
            aiStatus: 'done',
            clusterStatus: 'clustered',
            isAd: false,
            publicStatus: 'published',
            relevance: { gte: 0 },
            source: { is: { publicEnabled: true, deletedAt: null } },
          },
        },
      },
      orderBy: [{ publicDateKey: 'desc' }, { id: 'desc' }],
      take: CANDIDATE_ID_LIMIT + 1,
      select: { id: true },
    }),
  ]);
  const scanTruncated = refs.length > CANDIDATE_ID_LIMIT;
  const scanRefs = scanTruncated ? refs.slice(0, CANDIDATE_ID_LIMIT) : refs;
  const candidates = await mapEventsByIds(scanRefs.map((item) => item.id), (event): SiteValueCandidate | null => {
    const article = event.representativeArticle;
    if (!article) return null;
    if (!hasSiteValueSupplementSafety(event, article, settings)) return null;
    const storedAssessment = parseSiteValueAssessment(article.siteValueAssessment, article.siteValueVersion);
    const computedOnly = storedAssessment === null;
    // 有当前存储评估则沿用；过去没有存储评估的文章用当前规则实时计算，只标记为本次计算。
    const assessment = storedAssessment ?? evaluateSiteValue(buildSiteValueInputFromArticle(article));
    const siteRecommend = assessment.recommend;
    if (!siteRecommend && !assessment.manualReview) return null;
    const autoEligible = isSiteValueAutoEligible(event, article, settings);
    const legacyPushEligible = !article.isAd && article.score >= settings.minScore && article.relevance >= settings.minRelevance;
    return {
      eventId: event.id,
      articleId: article.id,
      title: article.title,
      sourceName: article.source.name,
      publicDateKey: event.publicDateKey,
      score: article.score,
      relevance: article.relevance,
      siteScore: assessment.score,
      siteRecommend,
      autoRecommend: assessment.autoRecommend,
      autoEligible,
      computedOnly,
      manualReview: assessment.manualReview,
      legacyPushEligible,
      assessment,
    };
  });
  const sorted = candidates.sort((left, right) => {
    const leftNew = left.siteRecommend && !left.legacyPushEligible ? 1 : 0;
    const rightNew = right.siteRecommend && !right.legacyPushEligible ? 1 : 0;
    return rightNew - leftNew
      || Number(right.siteRecommend) - Number(left.siteRecommend)
      || right.siteScore - left.siteScore
      || Number(right.autoEligible) - Number(left.autoEligible)
      || right.score - left.score
      || right.publicDateKey.localeCompare(left.publicDateKey)
      || right.eventId.localeCompare(left.eventId);
  });
  return {
    windowDays: days,
    windowStart: startDate,
    windowEnd: today,
    scanLimit: CANDIDATE_ID_LIMIT,
    displayLimit,
    scannedEvents: scanRefs.length,
    scanTruncated,
    eligibleCandidates: sorted.length,
    displayTruncated: sorted.length > displayLimit,
    items: sorted.slice(0, displayLimit),
  };
}
