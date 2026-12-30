/**
 * 用与后台回测相同的纯函数处理 stdin 中的脱敏特征 JSON（支持 JSON 数组或 NDJSON），
 * 只输出聚合指标；不输出/保存标识符、原文、品牌、城市或搜索词。
 *
 * 用法：
 *   ... | node_modules/.bin/tsx scripts/backtest-site-value.ts --days=30 --target-count=2 --min-score=75 --min-relevance=70
 */
import { readFileSync } from 'node:fs';
import { runSiteValueBacktest, type SiteValueBacktestRow } from '../src/lib/site-selection/backtest';
import { buildSiteValueInputFromSnapshot } from '../src/lib/site-selection/input';
import { evaluateSiteValue } from '../src/lib/site-selection/evaluate';
import { getPublicDateKey } from '../src/lib/shared/public-date';
import type { SiteValueAssessment } from '../src/contracts/site-selection';

interface RawRow {
  eventId: string;
  articleId: string;
  title: string;
  sourceName: string;
  publicDateKey: string;
  score: number;
  relevance: number;
  isAd: number | boolean;
  eligible: number | boolean;
  inPublicUniverse: number | boolean;
  manualPush: number | boolean;
  cleanContent: string | null;
  brand: string | null;
  eventSubjects: string | null;
  eventAction: string | null;
  eventObject: string | null;
  summary: string | null;
  keyPoints: string | null;
  category: string | null;
  aiConfidence: number | null;
  contentScore: number | null;
  eventScore: number | null;
  adProbability: number | null;
  aiSnapshot: string | null;
}

function arg(name: string, fallback: number): number {
  const prefix = `--${name}=`;
  const found = process.argv.find((item) => item.startsWith(prefix));
  const value = found ? Number(found.slice(prefix.length)) : NaN;
  return Number.isFinite(value) ? value : fallback;
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

function parseRawInput(text: string): RawRow[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) return JSON.parse(trimmed) as RawRow[];
  const rows: RawRow[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.trim()) continue;
    rows.push(JSON.parse(line) as RawRow);
  }
  return rows;
}

const toRow = (item: RawRow): SiteValueBacktestRow => {
  const { input, snapshotFallback } = buildSiteValueInputFromSnapshot({
    title: item.title,
    cleanContent: item.cleanContent,
    brand: item.brand,
    eventSubjects: item.eventSubjects,
    eventAction: item.eventAction,
    eventObject: item.eventObject,
    summary: item.summary,
    keyPoints: item.keyPoints,
    category: item.category,
    aiConfidence: item.aiConfidence,
    contentScore: item.contentScore,
    eventScore: item.eventScore,
    relevance: item.relevance,
    isAd: Boolean(item.isAd),
    adProbability: item.adProbability,
    aiSnapshot: item.aiSnapshot,
  });
  return {
    eventId: item.eventId,
    articleId: item.articleId,
    title: item.title,
    sourceName: item.sourceName,
    publicDateKey: item.publicDateKey,
    score: Number(item.score ?? 0),
    relevance: Number(item.relevance ?? 0),
    isAd: Boolean(item.isAd),
    eligible: Boolean(item.eligible),
    inPublicUniverse: Boolean(item.inPublicUniverse),
    manualPush: Boolean(item.manualPush),
    snapshotFallback,
    assessment: evaluateSiteValue(input),
  };
};

let raw: RawRow[];
try {
  raw = parseRawInput(readFileSync(0, 'utf8'));
} catch {
  console.error('输入解析失败：仅支持脱敏特征 JSON 数组或 NDJSON');
  process.exit(1);
}
const rows = raw.map(toRow) as Array<SiteValueBacktestRow & { assessment: SiteValueAssessment }>;
const days = arg('days', 30);
const targetCount = arg('target-count', 0);
const baseMinScore = arg('min-score', 75);
const baseMinRelevance = arg('min-relevance', 70);
const endDate = shiftDateKey(getPublicDateKey(Date.now()), -1);
const startDate = shiftDateKey(endDate, -(days - 1));
const result = runSiteValueBacktest(rows, {
  windowDays: days,
  windowStart: startDate,
  windowEnd: endDate,
  targetCount,
  baseMinScore,
  baseMinRelevance,
  simpleDropMinScore: Math.max(0, baseMinScore - 5),
  simpleDropMinRelevance: baseMinRelevance,
});
const { cases: _cases, ...aggregate } = result;
console.log(JSON.stringify(aggregate, null, 2));
if (process.argv.includes('--diagnostics')) {
  const summarize = (entries: Array<SiteValueBacktestRow & { assessment: SiteValueAssessment }>) => {
    const actionTypes: Record<string, number> = {};
    const stages: Record<string, number> = {};
    const entityTypes: Record<string, number> = {};
    const riskFlags: Record<string, number> = {};
    const observationReasons: Record<string, number> = {};
    const scoreBands = { low: 0, mid: 0, high: 0, recommend: 0, manualReview: 0 };
    for (const { assessment } of entries) {
      actionTypes[assessment.action.type] = (actionTypes[assessment.action.type] ?? 0) + 1;
      stages[assessment.action.stage] = (stages[assessment.action.stage] ?? 0) + 1;
      entityTypes[assessment.entityType] = (entityTypes[assessment.entityType] ?? 0) + 1;
      for (const flag of assessment.riskFlags) riskFlags[flag] = (riskFlags[flag] ?? 0) + 1;
      for (const reason of assessment.observationReasons) observationReasons[reason] = (observationReasons[reason] ?? 0) + 1;
      if (assessment.score < 40) scoreBands.low += 1;
      else if (assessment.score < 70) scoreBands.mid += 1;
      else scoreBands.high += 1;
      if (assessment.recommend) scoreBands.recommend += 1;
      if (assessment.manualReview) scoreBands.manualReview += 1;
    }
    return { n: entries.length, actionTypes, stages, entityTypes, riskFlags, observationReasons, scoreBands };
  };
  console.log(JSON.stringify({
    universe: summarize(rows.filter((item) => item.inPublicUniverse)),
    manual: summarize(rows.filter((item) => item.manualPush)),
    manualPublic: summarize(rows.filter((item) => item.manualPush && item.inPublicUniverse)),
    manualMissed: summarize(rows.filter((item) => item.manualPush && !item.assessment.recommend)),
    manualPublicMissed: summarize(rows.filter((item) => item.manualPush && item.inPublicUniverse && !item.assessment.recommend)),
    sameBand: summarize(rows.filter((item) => item.inPublicUniverse && item.eligible && !item.isAd && item.score >= baseMinScore - 5 && item.score < baseMinScore && item.relevance >= baseMinRelevance)),
  }, null, 2));
}
