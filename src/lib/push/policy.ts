/**
 * 推送策略与统一门禁。
 *
 * pushable where、紧急度和 retry 资格收敛到本模块；只有读取运行时设置的
 * 推送模式和免打扰时段保留为异步门禁，避免组件或 Route Handler 各自复制口径。
 */
import { Prisma } from '@prisma/client';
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
}

export async function readPushSettings(): Promise<PushSettings> {
  const pushMode = parsePushMode(await getSetting(SETTING_KEYS.PUSH_MODE));
  const minScore = parseInt(await getSetting(SETTING_KEYS.PUSH_MIN_SCORE) || '75', 10);
  const minRelevance = parseInt(await getSetting(SETTING_KEYS.PUSH_MIN_RELEVANCE) || '70', 10);
  return {
    pushMode,
    minScore,
    minRelevance,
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
 * 可推送事件的统一 where 条件——countPushableArticles 与 pushAllUnpushed 共用,
 * 避免两份复制 where 演化时口径分叉。
 *
 * 契约:只推 AI 真正分析过的文章(aiStatus='done')。'failed' 文章不进推送队列,
 * 守住「推给用户的都经过 AI」;它们仍在 analyzeAllPending 的重试池里下一轮重试。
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

export async function hasDuePushableEvent(settings: PushSettings, retryOnly = false): Promise<boolean> {
  const { from, where } = buildPushableRawQuery(settings, retryOnly);
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT events.id ${from} ${where} LIMIT 1
  `;
  return rows.length > 0;
}

export async function findPushableEventBatch(
  settings: PushSettings,
  retryOnly = false,
  limit = 100,
): Promise<PushableEventBatchRow[]> {
  const { from, where } = buildPushableRawQuery(settings, retryOnly);
  const rows = await db.$queryRaw<Array<{
    id: string; lastSeenAt: Date | number | string; representativeScore: number | null;
  }>>`
    SELECT events.id, events.lastSeenAt, j0.score AS representativeScore
    ${from} ${where}
    ORDER BY events.lastSeenAt DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    id: row.id,
    lastSeenAt: new Date(row.lastSeenAt),
    representativeArticle: { score: Number(row.representativeScore ?? 0) },
  }));
}

export async function countPushableEvents(settings: PushSettings, retryOnly = false): Promise<number> {
  const { from, where } = buildPushableRawQuery(settings, retryOnly);
  const [row] = await db.$queryRaw<Array<{ count: bigint | number }>>`
    SELECT COUNT(*) AS count ${from} ${where}
  `;
  return Number(row?.count ?? 0);
}
