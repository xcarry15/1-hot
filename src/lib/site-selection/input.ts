import { evaluateSiteValue, type SiteValueInput } from './evaluate';
import type { SiteValueAssessment } from '@/contracts/site-selection';

export interface SiteValueSourceArticle {
  title: string;
  cleanContent?: string | null;
  articleBody?: string | null;
  brand?: string | null;
  eventSubjects?: string | null;
  eventAction?: string | null;
  eventObject?: string | null;
  summary?: string | null;
  keyPoints?: string | null;
  category?: string | null;
  aiConfidence?: number | null;
  contentScore?: number | null;
  eventScore?: number | null;
  relevance?: number | null;
  isAd?: boolean | null;
  adProbability?: number | null;
  aiSnapshot?: string | null;
}

function parseSnapshot(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function valueOf<T>(record: Record<string, unknown>, keys: string[], fallback: T | null | undefined): T | null {
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null) return value as T;
  }
  return fallback ?? null;
}

export function buildSiteValueInputFromArticle(article: SiteValueSourceArticle): SiteValueInput {
  return {
    title: article.title ?? '',
    content: article.cleanContent || article.articleBody || '',
    brand: article.brand,
    eventSubjects: article.eventSubjects,
    eventAction: article.eventAction,
    eventObject: article.eventObject,
    summary: article.summary,
    keyPoints: article.keyPoints,
    category: article.category,
    aiConfidence: article.aiConfidence,
    contentScore: article.contentScore,
    eventScore: article.eventScore,
    relevance: article.relevance,
    isAd: article.isAd,
    adProbability: article.adProbability,
  };
}

/**
 * 历史回测只使用 AI 落库时的原始快照（不采用后续人工修正），
 * 缺失快照的旧行才回退到当前字段并计入 snapshotFallback。
 */
export function buildSiteValueInputFromSnapshot(article: SiteValueSourceArticle): {
  input: SiteValueInput;
  snapshotFallback: boolean;
} {
  const snapshot = parseSnapshot(article.aiSnapshot);
  const hasSnapshot = Object.keys(snapshot).length > 0;
  if (!hasSnapshot) {
    return { input: buildSiteValueInputFromArticle(article), snapshotFallback: true };
  }
  const input: SiteValueInput = {
    title: article.title ?? '',
    content: article.cleanContent || article.articleBody || '',
    brand: valueOf<string>(snapshot, ['brand'], article.brand),
    eventSubjects: valueOf<string>(snapshot, ['eventSubjects', 'event_subjects'], article.eventSubjects),
    eventAction: valueOf<string>(snapshot, ['eventAction', 'event_action'], article.eventAction),
    eventObject: valueOf<string>(snapshot, ['eventObject', 'event_object'], article.eventObject),
    summary: valueOf<string>(snapshot, ['summary'], article.summary),
    keyPoints: valueOf<string>(snapshot, ['keyPoints', 'key_points'], article.keyPoints),
    category: valueOf<string>(snapshot, ['category'], article.category),
    aiConfidence: valueOf<number>(snapshot, ['aiConfidence', 'confidence'], article.aiConfidence),
    contentScore: valueOf<number>(snapshot, ['contentScore', 'content_score'], article.contentScore),
    eventScore: valueOf<number>(snapshot, ['eventScore', 'event_score'], article.eventScore),
    relevance: valueOf<number>(snapshot, ['relevance'], article.relevance),
    isAd: valueOf<boolean>(snapshot, ['isAd', 'is_ad'], article.isAd),
    adProbability: valueOf<number>(snapshot, ['adProbability', 'ad_probability'], article.adProbability),
  };
  return { input, snapshotFallback: false };
}

export function evaluateArticleSiteValue(article: SiteValueSourceArticle): SiteValueAssessment {
  return evaluateSiteValue(buildSiteValueInputFromArticle(article));
}
