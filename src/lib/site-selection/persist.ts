import {
  SITE_VALUE_VERSION,
  type SiteValueAssessment,
} from '@/contracts/site-selection';
import { evaluateSiteValue, type SiteValueInput } from './evaluate';
import {
  buildSiteValueInputFromArticle,
  type SiteValueSourceArticle,
} from './input';

export interface SiteValueStoredFields {
  siteValueScore: number;
  siteValueRecommend: boolean;
  siteValueAutoRecommend: boolean;
  siteValueAssessment: string;
  siteValueVersion: string;
}

export function buildSiteValueUpdate(input: SiteValueInput): SiteValueStoredFields {
  const assessment = evaluateSiteValue(input);
  return {
    siteValueScore: assessment.score,
    siteValueRecommend: assessment.recommend,
    siteValueAutoRecommend: assessment.autoRecommend,
    siteValueAssessment: JSON.stringify(assessment),
    siteValueVersion: SITE_VALUE_VERSION,
  };
}

export function buildSiteValueUpdateFromArticle(article: SiteValueSourceArticle): SiteValueStoredFields {
  return buildSiteValueUpdate(buildSiteValueInputFromArticle(article));
}

export function parseSiteValueAssessment(raw: string | null | undefined, version: string | null | undefined): SiteValueAssessment | null {
  if (!raw || version !== SITE_VALUE_VERSION) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SiteValueAssessment>;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== SITE_VALUE_VERSION) return null;
    if (typeof parsed.score !== 'number' || typeof parsed.recommend !== 'boolean' || typeof parsed.autoRecommend !== 'boolean') return null;
    return parsed as SiteValueAssessment;
  } catch {
    return null;
  }
}

export function resolveSiteValueAssessment(article: SiteValueSourceArticle & {
  siteValueAssessment?: string | null;
  siteValueVersion?: string | null;
}): SiteValueAssessment {
  const stored = parseSiteValueAssessment(article.siteValueAssessment, article.siteValueVersion);
  return stored ?? evaluateSiteValue(buildSiteValueInputFromArticle(article));
}
