import type {
  SiteValueAssessment,
  SiteValueBacktestCase,
  SiteValueBacktestResult,
} from '@/contracts/site-selection';
import { SITE_VALUE_RECOMMEND_SCORE } from '@/contracts/site-selection';
import { evaluateSiteValue, type SiteValueInput } from './evaluate';

export interface SiteValueBacktestRow {
  eventId: string;
  articleId: string;
  title: string;
  sourceName: string;
  publicDateKey: string;
  score: number;
  relevance: number;
  isAd: boolean;
  eligible: boolean;
  inPublicUniverse: boolean;
  manualPush: boolean;
  snapshotFallback: boolean;
  input?: SiteValueInput;
  assessment?: SiteValueAssessment;
}

export interface SiteValueBacktestOptions {
  windowDays: number;
  windowStart: string;
  windowEnd: string;
  targetCount?: number;
  baseMinScore?: number;
  baseMinRelevance?: number;
  simpleDropMinScore?: number;
  simpleDropMinRelevance?: number;
}

type EvaluatedRow = SiteValueBacktestRow & {
  assessment: SiteValueAssessment;
  baseEligible: boolean;
  simpleDropEligible: boolean;
  siteEligible: boolean;
  strictEligible: boolean;
};

function dedupeByEvent(rows: SiteValueBacktestRow[]): SiteValueBacktestRow[] {
  const merged = new Map<string, SiteValueBacktestRow>();
  for (const row of rows) {
    const existing = merged.get(row.eventId);
    if (!existing) {
      merged.set(row.eventId, { ...row });
      continue;
    }
    merged.set(row.eventId, {
      ...existing,
      inPublicUniverse: existing.inPublicUniverse || row.inPublicUniverse,
      manualPush: existing.manualPush || row.manualPush,
      eligible: existing.eligible || row.eligible,
    });
  }
  return [...merged.values()];
}

function exclusionReason(row: EvaluatedRow, minRelevance: number): string | null {
  if (row.siteEligible) return null;
  if (!row.eligible) return 'ineligible_or_source';
  if (row.isAd) return 'ad';
  if (row.relevance < minRelevance) return 'relevance_below_threshold';
  const risk = row.assessment.riskFlags;
  if (risk.includes('ad')) return 'ad';
  if (risk.includes('online_only')) return 'online_only';
  if (risk.includes('negated_action')) return 'negated_action';
  if (risk.includes('action_conflict')) return 'action_conflict';
  if (risk.includes('rumor')) return 'rumor';
  if (risk.includes('low_confidence') || risk.includes('confidence_unknown')) return 'low_confidence';
  if (risk.includes('city_conflict')) return 'city_conflict';
  if (risk.includes('missing_action')) return 'no_store_action';
  if (risk.includes('missing_city')) return 'missing_city';
  if (risk.includes('missing_brand')) return 'missing_brand';
  if (risk.includes('legal_compliance')) return 'legal_risk';
  if (risk.includes('financial_distress')) return 'financial_risk';
  if (risk.includes('reputation')) return 'reputation_risk';
  if (row.assessment.action.type === 'close') return 'closure_only';
  if (row.assessment.action.type === 'unknown') return 'no_store_action';
  if (row.assessment.entityType === 'unknown') return 'entity_unknown';
  if (row.assessment.score < SITE_VALUE_RECOMMEND_SCORE) return 'score_below_threshold';
  return 'other';
}

function countReasons(rows: EvaluatedRow[], minRelevance: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const reason = exclusionReason(row, minRelevance);
    if (!reason) continue;
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1]));
}

function toCase(row: EvaluatedRow, tags: string[]): SiteValueBacktestCase {
  return {
    eventId: row.eventId,
    articleId: row.articleId,
    title: row.title,
    sourceName: row.sourceName,
    publicDateKey: row.publicDateKey,
    inPublicUniverse: row.inPublicUniverse,
    manualPush: row.manualPush,
    genericScore: row.score,
    relevance: row.relevance,
    siteScore: row.assessment.score,
    siteRecommend: row.assessment.recommend,
    autoRecommend: row.assessment.autoRecommend,
    manualReview: row.assessment.manualReview,
    baseEligible: row.baseEligible,
    simpleDropEligible: row.simpleDropEligible,
    riskFlags: row.assessment.riskFlags,
    tags,
    assessment: row.assessment,
  };
}

export function runSiteValueBacktest(
  rawRows: SiteValueBacktestRow[],
  options: SiteValueBacktestOptions,
): SiteValueBacktestResult {
  const baseMinScore = options.baseMinScore ?? 75;
  const baseMinRelevance = options.baseMinRelevance ?? 70;
  const simpleDropMinScore = options.simpleDropMinScore ?? baseMinScore - 5;
  const simpleDropMinRelevance = options.simpleDropMinRelevance ?? baseMinRelevance;
  const targetCount = Math.max(0, options.targetCount ?? 0);
  const rows: EvaluatedRow[] = dedupeByEvent(rawRows).map((row) => {
    const assessment = row.assessment ?? evaluateSiteValue(row.input as SiteValueInput);
    return {
      ...row,
      assessment,
      baseEligible: row.eligible && !row.isAd && row.score >= baseMinScore && row.relevance >= baseMinRelevance,
      simpleDropEligible: row.eligible && !row.isAd && row.score >= simpleDropMinScore && row.relevance >= simpleDropMinRelevance,
      siteEligible: row.eligible && !row.isAd && row.relevance >= baseMinRelevance && assessment.recommend,
      strictEligible: row.eligible && !row.isAd && row.relevance >= baseMinRelevance && assessment.autoRecommend,
    };
  });
  const universe = rows.filter((row) => row.inPublicUniverse);
  const manual = rows.filter((row) => row.manualPush);
  // 人工总体与公开样本交集分开；重合/补回/遗漏都必须落在公开样本内。
  const manualPublic = manual.filter((row) => row.inPublicUniverse);
  const baseRows = universe.filter((row) => row.baseEligible);
  const simpleRows = universe.filter((row) => row.simpleDropEligible);
  const siteRows = universe.filter((row) => row.siteEligible);
  const unionRows = universe.filter((row) => row.baseEligible || row.siteEligible);
  const strictRows = universe.filter((row) => row.strictEligible);
  const strictUnionRows = universe.filter((row) => row.baseEligible || row.strictEligible);
  const strictSiteOnlyRows = universe.filter((row) => row.strictEligible && !row.baseEligible);
  const strictBaseOnlyRows = universe.filter((row) => row.baseEligible && !row.strictEligible);
  const strictBaseOverlap = universe.filter((row) => row.baseEligible && row.strictEligible).length;
  const strictManualOverlap = manualPublic.filter((row) => row.strictEligible).length;
  const strictManualRecovered = manualPublic.filter((row) => !row.baseEligible && row.strictEligible).length;
  const strictManualMissedUnion = manualPublic.filter((row) => !row.baseEligible && !row.strictEligible).length;
  const baseManual = manualPublic.filter((row) => row.baseEligible).length;
  const simpleManual = manualPublic.filter((row) => row.simpleDropEligible).length;
  const siteManual = manualPublic.filter((row) => row.siteEligible).length;
  const manualRecoveredBySite = manualPublic.filter((row) => !row.baseEligible && row.siteEligible).length;
  const sameBand = universe.filter((row) => (
    row.eligible && !row.isAd && row.score >= simpleDropMinScore && row.score < baseMinScore
    && row.relevance >= baseMinRelevance
  ));
  const siteOverlapBase = universe.filter((row) => row.baseEligible && row.siteEligible).length;
  const siteOnlyRows = universe.filter((row) => row.siteEligible && !row.baseEligible);
  const baseOnlyRows = universe.filter((row) => row.baseEligible && !row.siteEligible);

  const selected: SiteValueBacktestCase[] = [];
  const used = new Set<string>();
  const manualSorted = [...manualPublic].sort((left, right) => (
    Number(right.siteEligible && !right.baseEligible) - Number(left.siteEligible && !left.baseEligible)
    || right.assessment.score - left.assessment.score
    || right.score - left.score
  ));
  for (const row of manualSorted.slice(0, 10)) {
    if (used.has(row.eventId)) continue;
    const tags = ['manual_force'];
    if (row.assessment.recommend) tags.push('site');
    if (row.assessment.autoRecommend) tags.push('strict_auto');
    if (row.baseEligible) tags.push('base');
    if (row.siteEligible && !row.baseEligible) tags.push('manual_recovered_by_site');
    if (!row.baseEligible) tags.push('base_miss');
    if (!row.simpleDropEligible) tags.push('simple_drop_miss');
    if (row.assessment.manualReview) tags.push('manual_review');
    selected.push(toCase(row, tags));
    used.add(row.eventId);
  }
  for (const row of [...siteOnlyRows].filter((item) => !item.manualPush).sort((left, right) => (
    right.assessment.score - left.assessment.score || right.score - left.score
  )).slice(0, 8)) {
    if (used.has(row.eventId) || selected.length >= 24) continue;
    selected.push(toCase(row, ['site_increment_over_base']));
    used.add(row.eventId);
  }
  for (const row of baseOnlyRows.filter((item) => !item.manualPush).sort((left, right) => right.score - left.score).slice(0, 4)) {
    if (used.has(row.eventId) || selected.length >= 24) continue;
    selected.push(toCase(row, ['base_only']));
    used.add(row.eventId);
  }
  for (const row of sameBand.filter((item) => !used.has(item.eventId) && !item.siteEligible).sort((left, right) => right.score - left.score).slice(0, 4)) {
    if (used.has(row.eventId) || selected.length >= 24) continue;
    selected.push(toCase(row, ['same_band_public', 'site_not_recommended']));
    used.add(row.eventId);
  }
  for (const row of universe.filter((item) => item.assessment.manualReview && !used.has(item.eventId)).slice(0, 4)) {
    if (used.has(row.eventId) || selected.length >= 24) continue;
    selected.push(toCase(row, ['manual_observation']));
    used.add(row.eventId);
  }

  return {
    windowDays: options.windowDays,
    windowStart: options.windowStart,
    windowEnd: options.windowEnd,
    targetCount,
    baseMinScore,
    baseMinRelevance,
    simpleDropMinScore,
    simpleDropMinRelevance,
    publicEvents: universe.length,
    manualForceEvents: manual.length,
    manualForceInPublicEvents: manualPublic.length,
    baseCandidates: baseRows.length,
    simpleDropCandidates: simpleRows.length,
    siteCandidates: siteRows.length,
    unionCandidates: unionRows.length,
    siteIncrementOverBase: siteOnlyRows.length,
    siteIncrementOverSimple: universe.filter((row) => row.siteEligible && !row.simpleDropEligible).length,
    unionIncrementOverSimple: universe.filter((row) => (row.baseEligible || row.siteEligible) && !row.simpleDropEligible).length,
    strictCandidates: strictRows.length,
    strictUnionCandidates: strictUnionRows.length,
    strictIncrementOverBase: strictSiteOnlyRows.length,
    strictBaseOverlap,
    strictBaseOnly: strictBaseOnlyRows.length,
    strictSiteOnly: strictSiteOnlyRows.length,
    strictManualOverlap,
    strictManualRecoveredBySite: strictManualRecovered,
    strictManualMissedByUnion: strictManualMissedUnion,
    baseManualOverlap: baseManual,
    simpleManualOverlap: simpleManual,
    siteManualOverlap: siteManual,
    manualRecoveredBySite,
    manualMissedByBase: manualPublic.length - baseManual,
    manualMissedBySimple: manualPublic.length - simpleManual,
    manualMissedBySite: manualPublic.length - siteManual,
    manualMissedByUnion: manualPublic.filter((row) => !row.baseEligible && !row.siteEligible).length,
    sameBandPublicEvents: sameBand.length,
    sameBandSiteRecommended: sameBand.filter((row) => row.siteEligible).length,
    overlapBaseAndSite: siteOverlapBase,
    baseOnly: baseOnlyRows.length,
    siteOnly: siteOnlyRows.length,
    manualReviewCandidates: universe.filter((row) => row.assessment.manualReview).length,
    deliveryDeltaOverBase: siteOnlyRows.length * targetCount,
    baseDeliveriesEstimate: baseRows.length * targetCount,
    unionDeliveriesEstimate: unionRows.length * targetCount,
    snapshotFallbackRows: rows.filter((row) => row.snapshotFallback).length,
    primaryExclusionReasons: countReasons(universe, baseMinRelevance),
    manualMissReasons: countReasons(manualPublic.filter((row) => !row.baseEligible && !row.siteEligible), baseMinRelevance),
    cases: selected,
    notes: [
      '按 Event 去重，每个 Event 仅用代表文章评估一次。',
      `基准=当前通用门槛（${baseMinScore}/${baseMinRelevance}）；简单降分参考=${simpleDropMinScore}/${simpleDropMinRelevance}；补充策略=旧门槛与选址推荐取并集去重。`,
      '人工强推仅作为诊断标签，不参与选址评分特征；人工选择不是真值。人工总体仅作窗口总量，重合/补回/遗漏均在公开样本交集中计算。',
      '回测使用 AI 原始快照和文本确定性证据，不采用后续人工覆盖；缺失快照才回退当前字段。',
      '宽松选址规则保留人工筛选召回；自动补推还必须满足独立严格规则：原标题直接支持线下开店/扩张动作及地点或项目，排除纯背景、计划/事实矛盾与疑似关店/暂停营业。',
      '两套规则均只放宽通用综合分，仍需真实相关度达标与完整公开/来源/置信度/非广告/人工否决门禁；未模拟 Webhook 配置、免打扰、重试和历史推送拦截。',
      '投递差值=新增（并集-基准）×当前目标数，仅用于估算策略增量；不代表真实发送量。',
    ],
  };
}
