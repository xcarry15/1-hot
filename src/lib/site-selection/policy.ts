import { AI_ANALYSIS_REVIEW_CONFIDENCE_THRESHOLD } from '@/contracts/ai-confidence';
import { PUSH_MAX_RETRIES } from '@/contracts/push';
import { SITE_VALUE_VERSION, type SiteValueAssessment } from '@/contracts/site-selection';
import { parseSiteValueAssessment } from './persist';

export interface SiteValueEligibilityArticle {
  id: string;
  publicStatus: string;
  relevance: number;
  isAd: boolean;
  adProbability: number | null;
  aiStatus: string;
  clusterStatus: string;
  aiConfidence: number | null;
  technicalIgnoredAt: Date | null;
  technicalIgnoredStages: string;
  siteValueRecommend: boolean;
  siteValueAutoRecommend: boolean;
  siteValueVersion: string;
  siteValueAssessment: string;
  source: {
    publicEnabled: boolean;
    deletedAt: Date | null;
  };
}

export interface SiteValueEligibilityEvent {
  status: string;
  clusterReviewStatus: string;
  publicStatus: string;
  representativeArticleId: string | null;
  createdAt: Date;
  publicPublishedAt: Date | null;
  pushBlockedReason: string;
  pushRetryCount: number;
  siteValueRecommend: boolean;
  siteValueAutoRecommend: boolean;
}

export interface SiteValueSupplementSettings {
  minRelevance: number;
  siteValueAutoPushEnabled?: boolean;
  siteValueActivatedAt?: number | null;
}

function isTechnicalPushIgnored(article: Pick<SiteValueEligibilityArticle, 'technicalIgnoredAt' | 'technicalIgnoredStages'>): boolean {
  if (article.technicalIgnoredAt === null) return false;
  if (!article.technicalIgnoredStages) return true;
  return article.technicalIgnoredStages.split('|').includes('push');
}

/** 影子/候选/自动补充共用的安全资格；不包含开关与启用时间水位。 */
export function hasSiteValueSupplementSafety(
  event: Pick<SiteValueEligibilityEvent, 'status' | 'clusterReviewStatus' | 'publicStatus' | 'representativeArticleId' | 'pushBlockedReason' | 'pushRetryCount'>,
  article: SiteValueEligibilityArticle,
  settings: SiteValueSupplementSettings,
): boolean {
  if (event.status !== 'active' || event.clusterReviewStatus !== 'confirmed') return false;
  if (event.representativeArticleId !== article.id) return false;
  if (event.publicStatus !== 'published' || article.publicStatus !== 'published') return false;
  if ((event.pushBlockedReason ?? '') !== '') return false;
  if ((event.pushRetryCount ?? 0) >= PUSH_MAX_RETRIES) return false;
  if (article.relevance < settings.minRelevance) return false;
  if (article.isAd || (article.adProbability ?? 0) >= 50) return false;
  if (article.aiStatus !== 'done' || article.clusterStatus !== 'clustered') return false;
  if (article.aiConfidence === null || article.aiConfidence < AI_ANALYSIS_REVIEW_CONFIDENCE_THRESHOLD) return false;
  if (isTechnicalPushIgnored(article)) return false;
  if (!article.source.publicEnabled || article.source.deletedAt !== null) return false;
  return true;
}

/** 当前实际代表与当前评估版本的自动补充资格（供最终发送前二次门禁）。 */
export function isSiteValueAutoEligible(
  event: SiteValueEligibilityEvent,
  article: SiteValueEligibilityArticle,
  settings: SiteValueSupplementSettings,
): boolean {
  if (!settings.siteValueAutoPushEnabled || !settings.siteValueActivatedAt) return false;
  if (!event.createdAt || event.createdAt.getTime() < settings.siteValueActivatedAt) return false;
  if (!event.publicPublishedAt || event.publicPublishedAt.getTime() < settings.siteValueActivatedAt) return false;
  if (!event.siteValueAutoRecommend || !article.siteValueAutoRecommend) return false;
  if (!event.siteValueRecommend || !article.siteValueRecommend) return false;
  if (article.siteValueVersion !== SITE_VALUE_VERSION) return false;
  const assessment: SiteValueAssessment | null = parseSiteValueAssessment(article.siteValueAssessment, article.siteValueVersion);
  if (!assessment || assessment.version !== SITE_VALUE_VERSION || !assessment.recommend || !assessment.autoRecommend) return false;
  return hasSiteValueSupplementSafety(event, article, settings);
}
