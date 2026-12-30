/**
 * 推送策略与统一门禁。
 *
 * pushable where、紧急度和 retry 资格收敛到本模块；只有读取运行时设置的
 * 推送模式和免打扰时段保留为异步门禁，避免组件或 Route Handler 各自复制口径。
 */
import { Prisma } from '@prisma/client';
import { AI_ANALYSIS_REVIEW_CONFIDENCE_THRESHOLD } from '@/contracts/ai-confidence';
import { SITE_VALUE_VERSION } from '@/contracts/site-selection';
import { parsePushMode, PUSH_MAX_RETRIES, type PushMode } from '@/contracts/push';
import { db } from '@/lib/db';
import { getSetting, SETTING_KEYS } from '@/lib/settings';
import { DEFAULT_QUIET_END, DEFAULT_QUIET_START, isWithinQuietHours } from '@/lib/quiet-hours';
import { notIgnoredForTechnicalStage } from '@/lib/technical-ignore';

export { PUSH_MAX_RETRIES } from '@/contracts/push';

export const PUSH_RETRY_DELAY_MS = 6 * 60 * 60 * 1000; // 6h

/**
 * 单条 PushDelivery 记录的累计投递尝试上限（跨 Job），防止 repush_all /
 * manual_force 反复领取 succeeded/unknown 记录后无限真实重发飞书消息。
 * 默认 20，可用环境变量 PUSH_DELIVERY_MAX_ATTEMPTS 调整；非法值回退默认值。
 * normal / retry_failed 受 PUSH_MAX_RETRIES(5) 约束，远不会触及此上限。
 */
const configuredMaxDeliveryAttempts = Number.parseInt(process.env.PUSH_DELIVERY_MAX_ATTEMPTS ?? '', 10);
export const PUSH_DELIVERY_MAX_ATTEMPTS = Number.isFinite(configuredMaxDeliveryAttempts) && configuredMaxDeliveryAttempts > 0
  ? configuredMaxDeliveryAttempts
  : 20;

export interface PushSettings {
  pushMode: PushMode;
  minScore: number;
  minRelevance: number;
  siteValueAutoPushEnabled?: boolean;
  siteValueActivatedAt?: number | null;
}

export async function readPushSettings(): Promise<PushSettings> {
  const [pushModeRaw, minScoreRaw, minRelevanceRaw, siteValueRaw, siteActivatedRaw] = await Promise.all([
    getSetting(SETTING_KEYS.PUSH_MODE),
    getSetting(SETTING_KEYS.PUSH_MIN_SCORE),
    getSetting(SETTING_KEYS.PUSH_MIN_RELEVANCE),
    getSetting(SETTING_KEYS.SITE_VALUE_AUTO_PUSH_ENABLED),
    getSetting(SETTING_KEYS.SITE_VALUE_ACTIVATED_AT),
  ]);
  const pushMode = parsePushMode(pushModeRaw);
  const minScore = parseInt(minScoreRaw || '75', 10);
  const minRelevance = parseInt(minRelevanceRaw || '70', 10);
  const siteValueActivatedAt = Number(siteActivatedRaw);
  return {
    pushMode,
    minScore,
    minRelevance,
    siteValueAutoPushEnabled: siteValueRaw === 'true',
    siteValueActivatedAt: Number.isFinite(siteValueActivatedAt) && siteValueActivatedAt > 0 ? siteValueActivatedAt : null,
  };
}

/** full-pipeline job 跑完后是否需要立即推送：realtime 才推。 */
export async function isWithinConfiguredQuietHours(now = new Date()): Promise<boolean> {
  const [start, end] = await Promise.all([
    getSetting(SETTING_KEYS.CRAWL_QUIET_START),
    getSetting(SETTING_KEYS.CRAWL_QUIET_END),
  ]);
  return isWithinQuietHours(now, start || DEFAULT_QUIET_START, end || DEFAULT_QUIET_END);
}

export async function shouldPushAtPipelineEnd(options?: { respectQuietHours?: boolean; now?: Date }): Promise<boolean> {
  if ((await readPushSettings()).pushMode !== 'realtime') return false;
  if (options?.respectQuietHours && await isWithinConfiguredQuietHours(options.now)) return false;
  return true;
}

/**
 * 旧门槛通用分支的 Prisma where 形态（供边界测试和诊断对照使用）。
 * 运行时队列由下方参数化 raw query 统一合并通用分支与显式启用的选址补充分支，
 * 两个分支共享同一套 AI/聚类/代表/来源/技术忽略安全门禁与 Retry 窗口。
 */
export function pushableWhere(settings: PushSettings, retryOnly = false) {
  return {
    pushedAt: null,
    pushBlockedReason: '',
    pushRetryCount: { lt: PUSH_MAX_RETRIES },
    status: 'active' as const,
    clusterReviewStatus: 'confirmed' as const,
    // 触发器维护的静态代表资格与分数，让 events_push_queue_idx 裁掉历史不满足门禁的事件；
    // 下方完整 representativeArticle 门禁继续保留，确保即使物化值异常也不会误选。
    pushRepEligible: true,
    pushRepScore: { gte: settings.minScore },
    pushRepRelevance: { gte: settings.minRelevance },
    representativeArticle: {
      is: {
        score: { gte: settings.minScore },
        relevance: { gte: settings.minRelevance },
        isAd: false,
        aiStatus: 'done' as const,
        clusterStatus: 'clustered' as const,
        AND: [notIgnoredForTechnicalStage('push')],
        source: { is: { deletedAt: null } },
      },
    },
    OR: [
      ...(retryOnly ? [] : [{ nextPushRetryAt: null }]),
      { nextPushRetryAt: { lte: new Date() } },
    ],
  };
}


export interface PushableEventBatchRow {
  id: string;
  lastSeenAt: Date;
  representativeArticle: { score: number } | null;
}

/**
 * 推送检查热点使用固定 INDEXED BY events_push_queue_idx 的参数化查询。
 * WHERE 与 pushableWhere 保持一致，但未 ANALYZE 或统计失真时也不会退化为扫描
 * 全部历史 active Event。数据库异常直接上抛，不能吞掉防重/推送门禁错误。
 */
function buildPushableRawQuery(settings: PushSettings, retryOnly: boolean) {
  const nowMs = Date.now();
  const from = Prisma.sql`
    FROM events INDEXED BY events_push_queue_idx
    LEFT JOIN articles AS j0 ON j0.id = events.representativeArticleId
    LEFT JOIN sources AS j1 ON j1.id = j0.sourceId
  `;
  const where = Prisma.sql`
    WHERE events.pushedAt IS NULL
      AND events.pushBlockedReason = ''
      AND events.pushRetryCount < ${PUSH_MAX_RETRIES}
      AND events.status = 'active'
      AND events.clusterReviewStatus = 'confirmed'
      AND events.pushRepEligible = 1
      AND events.pushRepScore >= ${settings.minScore}
      AND events.pushRepRelevance >= ${settings.minRelevance}
      AND j0.score >= ${settings.minScore}
      AND j0.relevance >= ${settings.minRelevance}
      AND j0.isAd = 0
      AND j0.aiStatus = 'done'
      AND j0.clusterStatus = 'clustered'
      AND (j0.technicalIgnoredAt IS NULL OR (
        j0.technicalIgnoredStages <> '' AND j0.technicalIgnoredStages NOT LIKE '%|push|%'
      ))
      AND j1.id IS NOT NULL AND j1.deletedAt IS NULL AND j0.id IS NOT NULL
      ${retryOnly
        ? Prisma.sql`AND events.nextPushRetryAt IS NOT NULL AND events.nextPushRetryAt <= ${nowMs}`
        : Prisma.sql`AND (events.nextPushRetryAt IS NULL OR events.nextPushRetryAt <= ${nowMs})`}
  `;
  return { from, where };
}

function buildSiteValueRawQuery(settings: PushSettings, retryOnly: boolean) {
  if (!settings.siteValueAutoPushEnabled || !settings.siteValueActivatedAt) return null;
  const nowMs = Date.now();
  const cutoff = settings.siteValueActivatedAt;
  const from = Prisma.sql`
    FROM events INDEXED BY events_site_value_queue_idx
    LEFT JOIN articles AS j0 ON j0.id = events.representativeArticleId
    LEFT JOIN sources AS j1 ON j1.id = j0.sourceId
  `;
  const where = Prisma.sql`
    WHERE events.pushedAt IS NULL
      AND events.pushBlockedReason = ''
      AND events.pushRetryCount < ${PUSH_MAX_RETRIES}
      AND events.status = 'active'
      AND events.clusterReviewStatus = 'confirmed'
      AND events.publicStatus = 'published'
      AND events.publicPublishedAt IS NOT NULL
      AND events.publicPublishedAt >= ${cutoff}
      AND events.createdAt >= ${cutoff}
      AND events.pushRepEligible = 1
      AND events.siteValueRecommend = 1
      AND events.siteValueAutoRecommend = 1
      AND j0.id IS NOT NULL
      AND j0.publicStatus = 'published'
      AND j0.relevance >= ${settings.minRelevance}
      AND j0.isAd = 0
      AND (j0.adProbability IS NULL OR j0.adProbability < 50)
      AND j0.aiStatus = 'done'
      AND j0.clusterStatus = 'clustered'
      AND j0.aiConfidence IS NOT NULL AND j0.aiConfidence >= ${AI_ANALYSIS_REVIEW_CONFIDENCE_THRESHOLD}
      AND j0.siteValueRecommend = 1
      AND j0.siteValueAutoRecommend = 1
      AND j0.siteValueVersion = ${SITE_VALUE_VERSION}
      AND (j0.technicalIgnoredAt IS NULL OR (
        j0.technicalIgnoredStages <> '' AND j0.technicalIgnoredStages NOT LIKE '%|push|%'
      ))
      AND j1.id IS NOT NULL AND j1.publicEnabled = 1 AND j1.deletedAt IS NULL
      ${retryOnly
        ? Prisma.sql`AND events.nextPushRetryAt IS NOT NULL AND events.nextPushRetryAt <= ${nowMs}`
        : Prisma.sql`AND (events.nextPushRetryAt IS NULL OR events.nextPushRetryAt <= ${nowMs})`}
  `;
  return { from, where };
}

export async function hasDuePushableEvent(settings: PushSettings, retryOnly = false): Promise<boolean> {
  const generic = buildPushableRawQuery(settings, retryOnly);
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT events.id ${generic.from} ${generic.where} LIMIT 1
  `;
  if (rows.length > 0) return true;
  const site = buildSiteValueRawQuery(settings, retryOnly);
  if (!site) return false;
  const siteRows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT events.id ${site.from} ${site.where} LIMIT 1
  `;
  return siteRows.length > 0;
}

export async function findPushableEventBatch(
  settings: PushSettings,
  retryOnly = false,
  limit = 100,
): Promise<PushableEventBatchRow[]> {
  const generic = buildPushableRawQuery(settings, retryOnly);
  const queryRows = (query: { from: Prisma.Sql; where: Prisma.Sql }) => db.$queryRaw<Array<{
    id: string; lastSeenAt: Date | number | string; representativeScore: number | null;
  }>>`SELECT events.id, events.lastSeenAt, j0.score AS representativeScore ${query.from} ${query.where} ORDER BY events.lastSeenAt DESC LIMIT ${limit}`;
  const rows = await queryRows(generic);
  const site = buildSiteValueRawQuery(settings, retryOnly);
  if (site) rows.push(...await queryRows(site));
  const deduped = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!deduped.has(row.id)) deduped.set(row.id, row);
  return [...deduped.values()]
    .sort((left, right) => new Date(right.lastSeenAt).getTime() - new Date(left.lastSeenAt).getTime())
    .slice(0, limit)
    .map((row) => ({
      id: row.id,
      lastSeenAt: new Date(row.lastSeenAt),
      representativeArticle: { score: Number(row.representativeScore ?? 0) },
    }));
}

export async function countPushableEvents(settings: PushSettings, retryOnly = false): Promise<number> {
  const generic = buildPushableRawQuery(settings, retryOnly);
  const site = buildSiteValueRawQuery(settings, retryOnly);
  if (!site) {
    const [row] = await db.$queryRaw<Array<{ count: bigint | number }>>`
      SELECT COUNT(*) AS count ${generic.from} ${generic.where}
    `;
    return Number(row?.count ?? 0);
  }
  const [row] = await db.$queryRaw<Array<{ count: bigint | number }>>`
    SELECT COUNT(*) AS count FROM (
      SELECT events.id ${generic.from} ${generic.where}
      UNION
      SELECT events.id ${site.from} ${site.where}
    ) AS pushable_events
  `;
  return Number(row?.count ?? 0);
}
