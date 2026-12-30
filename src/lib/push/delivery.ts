/**
 * Event 级 push delivery with PushDelivery Ledger.
 *
 * 规则：
 *   - 当前投递真相 = 当前启用且非空目标各自最新 PushDelivery 状态；Sending/Unknown 分离展示。
 *   - 合并后的目标投递按启用目标沿合并血缘继承，不搬迁或改写源 Event 的历史 Delivery。
 *   - 阻断（重复/Unknown/人工）与真实失败计数分离；任何模式都不能绕过基础资格。
 *   - 活跃 sending 跨模式、跨内容版本共享互斥；人工模式必须显式确认并留痕。
 */

import { createHash } from 'node:crypto';
import type { PushDelivery } from '@prisma/client';
import { db } from '@/lib/db';
import { withTransientSqliteRetry } from '@/lib/sqlite-write-queue';
import { assertNotAborted } from '@/lib/worker-stop';
import { assertWorkerCanWrite } from '@/lib/execution-write-guard';
import { getRelatedArticles } from '@/lib/article-related-service';
import { getWebhookConfigs, type WebhookConfig } from '@/lib/settings';
import { findRecentPushedEventDuplicate } from '@/lib/event-clustering-service';
import { PUSH_DELIVERY_MAX_ATTEMPTS, PUSH_MAX_RETRIES, PUSH_RETRY_DELAY_MS, readPushSettings } from '@/lib/push/policy';
import { getPushUrgency, buildFeishuCard } from '@/lib/push/feishu-card';
import { sendFeishuWebhook, type SingleWebhookPushResult } from '@/lib/push/feishu-transport';
import { getEventReleaseBlockReason, type EventReleaseBlockReason } from '@/lib/event-release-policy';
import { maskWebhookTarget } from '@/lib/webhook-display';
import { computeLegacyPushTargetHash, computePushTargetHash } from '@/lib/push/target-identity';
import { isTechnicalStageIgnored, withTechnicalStageIgnore } from '@/lib/technical-ignore';
import { isSiteValueAutoEligible } from '@/lib/site-selection/policy';

export type PushDeliveryMode = 'normal' | 'retry_failed' | 'manual_force' | 'repush_all';

export interface PushEventOptions {
  /** manual_force 覆盖 unknown 目标的显式确认。 */
  confirmUnknown?: boolean;
  /** repush_all 会重发已成功目标的显式风险确认。 */
  confirmRisk?: boolean;
  actor?: string;
  reason?: string;
  /** 人工补发时显式限定目标（PushTarget.id）；不传则保持原有模式语义。 */
  targetIds?: string[];
}

const DELIVERY_LEASE_DURATION_MS = 120_000;

export interface PushTargetState {
  targetId: string | null;
  /** 仅供服务端内部选择目标；API DTO 必须使用 maskedWebhook，不得透出明文。 */
  webhookUrl: string;
  maskedWebhook: string;
  webhookRemark: string;
  latestStatus: 'success' | 'failure' | 'never_attempted' | 'unknown' | 'sending';
  latestCreatedAt: Date | null;
  latestUpdatedAt?: Date;
  leaseExpiresAt?: Date | null;
  /** 该结果是否继承自已合并来源 Event 的历史投递。 */
  inherited?: boolean;
  /** 发生时代表文章；与当前代表变化解耦。 */
  latestRepresentativeArticleId?: string | null;
  /** 最近一次投递的失败/未知说明；仅用于管理端技术恢复界面。 */
  latestError: string | null;
}

export interface PushArticleResult {
  status: 'completed' | 'partial' | 'failed' | 'no_webhooks';
  mode: PushDeliveryMode;
  attempted: number;
  succeeded: number;
  failed: number;
  skipped: number;
  message: string;
}

function targetIdForConfig(
  config: WebhookConfig,
  targetByHash: Map<string, string>,
): string | null {
  // 兼容既有目标行：先绑定历史 hash，再新完整 hash。
  return targetByHash.get(computeLegacyPushTargetHash(config.url))
    ?? targetByHash.get(computePushTargetHash(config.url))
    ?? null;
}

/** Find or create a PushTarget for a given webhook config. */
async function resolvePushTarget(config: WebhookConfig): Promise<{ id: string; name: string; urlHash: string }> {
  const urlHash = computePushTargetHash(config.url);
  const legacyHash = computeLegacyPushTargetHash(config.url);
  const targetName = config.remark.trim() || maskWebhookTarget(config.url);
  const targetModel = db.pushTarget as unknown as {
    findFirst?: (args: unknown) => Promise<{ id: string; name: string; urlHash: string } | null>;
    create?: (args: unknown) => Promise<{ id: string; name: string; urlHash: string }>;
    update?: (args: unknown) => Promise<unknown>;
  };
  if (typeof targetModel.findFirst !== 'function') {
    // 兼容只实现 upsert 的旧测试桩；生产 Prisma 始终走下方完整身份解析。
    return db.pushTarget.upsert({
      where: { urlHash: legacyHash },
      create: { name: targetName, urlHash: legacyHash },
      update: { name: targetName },
      select: { id: true, name: true, urlHash: true },
    });
  }
  const existing = await targetModel.findFirst({
    where: { urlHash: { in: [urlHash, legacyHash] } },
    select: { id: true, name: true, urlHash: true },
  });
  if (existing) {
    if (existing.name === targetName) return existing;
    await targetModel.update?.({
      where: { id: existing.id },
      data: { name: targetName },
      select: { id: true, name: true, urlHash: true },
    });
    return { ...existing, name: targetName };
  }
  try {
    if (typeof targetModel.create === 'function') {
      return await targetModel.create({
        data: { name: targetName, urlHash },
        select: { id: true, name: true, urlHash: true },
      });
    }
    return await db.pushTarget.upsert({
      where: { urlHash },
      create: { name: targetName, urlHash },
      update: { name: targetName },
      select: { id: true, name: true, urlHash: true },
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error as { code: string }).code === 'P2002') {
      const raced = await targetModel.findFirst!({
        where: { urlHash: { in: [urlHash, legacyHash] } },
        select: { id: true, name: true, urlHash: true },
      });
      if (raced) return raced;
    }
    throw error;
  }
}

function contentVersion(article: {
  id: string;
  title: string;
  summary?: string;
  brand?: string;
  category?: string;
  score: number;
  relevance: number;
  keyPoints?: string;
  isAd: boolean;
  originalSource?: string | null;
  source?: { name: string } | null;
  updatedAt?: Date | null;
}): string {
  const sourceName = article.originalSource || article.source?.name || '';
  return createHash('sha256')
    .update(`${article.id}|${article.title}|${article.summary || ''}|${article.brand || ''}|${article.category || ''}|${article.score}|${article.relevance}|${article.keyPoints || ''}|${article.isAd ? '1' : '0'}|${sourceName}`)
    .digest('hex').slice(0, 12);
}

function activeSendingStatus(leaseExpiresAt: Date | null | undefined, now: Date): 'sending' | 'unknown' {
  return leaseExpiresAt && leaseExpiresAt.getTime() > now.getTime() ? 'sending' : 'unknown';
}

/**
 * 读取启用目标的当前投递状态。合并血缘中成功/失败/未知的投递按目标继承；
 * 不搬迁/不复制 PushDelivery 记录，源 Event 历史保持原样。
 */
export async function getPushTargetStatesForEvents(eventIds: string[]): Promise<Map<string, PushTargetState[]>> {
  const uniqueEventIds = [...new Set(eventIds.filter(Boolean))];
  const result = new Map(uniqueEventIds.map((eventId) => [eventId, [] as PushTargetState[]]));
  if (uniqueEventIds.length === 0) return result;

  const enabled = Array.from(new Map((await getWebhookConfigs())
    .filter((config) => config.enabled && config.url.trim())
    .map((config) => [config.url.trim(), { ...config, url: config.url.trim() }])).values());
  if (enabled.length === 0) return result;

  const fullHashes = enabled.map((config) => computePushTargetHash(config.url));
  const legacyHashes = enabled.map((config) => computeLegacyPushTargetHash(config.url));
  const targets = await db.pushTarget.findMany({
    where: { urlHash: { in: [...fullHashes, ...legacyHashes] } },
    select: { id: true, urlHash: true },
  });
  const targetByHash = new Map(targets.map((target) => [target.urlHash, target.id]));
  const targetIds = targets.map((target) => target.id);
  const targetIdByIndex = enabled.map((config) => targetIdForConfig(config, targetByHash));

  // 同一语句在一致快照中读取 root Event 及其有界合并血缘，每个启用目标取最新投递。
  type Delivery = Pick<PushDelivery, 'eventId' | 'targetId' | 'representativeArticleId' | 'status' | 'updatedAt' | 'createdAt' | 'lastError' | 'leaseExpiresAt'> & {
    sourceEventId?: string;
  };
  const deliveries = targetIds.length === 0 ? [] : await withTransientSqliteRetry(() => db.$queryRaw<Delivery[]>`
    WITH RECURSIVE lineage(rootId, eventId, depth) AS (
      SELECT value, value, 0 FROM json_each(${JSON.stringify(uniqueEventIds)})
      UNION ALL
      SELECT l.rootId, e.id, l.depth + 1
      FROM events e JOIN lineage l ON e.mergedIntoId = l.eventId
      WHERE l.depth < 16
    ),
    ranked AS (
      SELECT l.rootId AS rootId, l.eventId AS sourceEventId, d.targetId, d.status,
             d.representativeArticleId, d.updatedAt, d.createdAt, d.lastError, d.leaseExpiresAt,
             ROW_NUMBER() OVER (
               PARTITION BY l.rootId, d.targetId
               ORDER BY d.updatedAt DESC, d.createdAt DESC
             ) AS rn
      FROM lineage l JOIN push_deliveries d ON d.eventId = l.eventId
      WHERE d.targetId IN (SELECT value FROM json_each(${JSON.stringify(targetIds)}))
    )
    SELECT CAST(rootId AS TEXT) AS eventId, CAST(sourceEventId AS TEXT) AS sourceEventId, targetId, status, representativeArticleId, updatedAt, createdAt, lastError, leaseExpiresAt
    FROM ranked WHERE rn = 1
  `);

  const latest = new Map<string, Delivery>();
  for (const delivery of deliveries) {
    const key = `${delivery.eventId}\u0000${delivery.targetId}`;
    if (!latest.has(key)) latest.set(key, delivery);
  }
  const now = new Date();
  for (const eventId of uniqueEventIds) {
    result.set(eventId, enabled.map((config, index) => {
      const targetId = targetIdByIndex[index];
      const delivery = targetId ? latest.get(`${eventId}\u0000${targetId}`) : undefined;
      let latestStatus: PushTargetState['latestStatus'] = 'never_attempted';
      if (delivery) {
        if (delivery.status === 'succeeded') latestStatus = 'success';
        else if (delivery.status === 'unknown') latestStatus = 'unknown';
        else if (delivery.status === 'sending') latestStatus = activeSendingStatus(delivery.leaseExpiresAt, now);
        else if (delivery.status === 'failed') latestStatus = 'failure';
        else latestStatus = 'never_attempted';
      }
      const sourceEventId = delivery?.sourceEventId ?? delivery?.eventId;
      return {
        targetId: targetId ?? null,
        webhookUrl: config.url,
        maskedWebhook: maskWebhookTarget(config.url),
        webhookRemark: config.remark || '',
        latestStatus,
        latestUpdatedAt: delivery?.updatedAt,
        latestCreatedAt: delivery?.createdAt ?? null,
        leaseExpiresAt: delivery?.leaseExpiresAt ?? null,
        inherited: Boolean(delivery && sourceEventId && sourceEventId !== eventId),
        latestRepresentativeArticleId: delivery?.representativeArticleId ?? null,
        latestError: delivery?.lastError || null,
      };
    }));
  }
  return result;
}

export async function getPushTargetStates(eventId: string): Promise<PushTargetState[]> {
  return (await getPushTargetStatesForEvents([eventId])).get(eventId) ?? [];
}

export async function getFailedPushTargets(eventId: string): Promise<PushTargetState[]> {
  return (await getPushTargetStates(eventId)).filter(
    (target) => target.latestStatus === 'failure',
  );
}

/**
 * 将过期 sending Delivery 一次性标记为 unknown。
 * 只能由定时维护、Job 启动前、人工推送前调用，读取路径不触发写操作。
 */
export async function cleanupExpiredSendingDeliveries(): Promise<number> {
  const now = new Date();
  const result = await db.pushDelivery.updateMany({
    where: {
      status: 'sending',
      OR: [
        { leaseExpiresAt: null },
        { leaseExpiresAt: { lt: now } },
      ],
    },
    data: {
      status: 'unknown',
      lastError: '投递租约已过期，结果未知；需要人工强制推送确认',
      completedAt: now,
      leaseOwner: '',
      leaseExpiresAt: null,
    },
  });
  if (result.count > 0) {
    console.log(`[push] cleaned up ${result.count} expired sending deliveries`);
  }
  return result.count;
}

/** Push a single article to all enabled Feishu webhooks. */
export function pushArticleToFeishu(
  articleId: string,
  mode: PushDeliveryMode = 'normal',
  signal?: AbortSignal,
  options: PushEventOptions = {},
): Promise<PushArticleResult> {
  return db.article.findUnique({ where: { id: articleId }, select: { eventId: true } }).then((article) => {
    if (!article?.eventId) return emptyPushResult(mode, 'failed', '文章尚未完成事件聚类');
    return pushEventToFeishu(article.eventId, mode, signal, options);
  });
}

export function pushEventToFeishu(
  eventId: string,
  mode: PushDeliveryMode = 'normal',
  signal?: AbortSignal,
  options: PushEventOptions = {},
): Promise<PushArticleResult> {
  return pushEventToFeishuInternal(eventId, mode, signal, options);
}

async function pushEventToFeishuInternal(
  eventId: string,
  mode: PushDeliveryMode,
  signal?: AbortSignal,
  options: PushEventOptions = {},
): Promise<PushArticleResult> {
  assertNotAborted(signal);
  const event = await db.event.findUnique({
    where: { id: eventId },
    include: { representativeArticle: { include: { source: { select: { name: true, publicEnabled: true, deletedAt: true } } } } },
  });
  if (!event || !event.representativeArticle) return emptyPushResult(mode, 'failed', '事件或代表文章不存在');
  const article = event.representativeArticle;
  const releaseBlock = getEventReleaseBlockReason(event, article.id, article);
  if (releaseBlock) {
    const messages: Record<EventReleaseBlockReason, string> = {
      'event-not-active': '事件不是 active 状态，不能推送',
      'event-needs-review': '事件仍待聚类复核，不能推送',
      'representative-missing': '事件缺少代表文章，不能推送',
      'article-not-representative': '当前文章不是事件代表文章，不能推送',
      'cluster-not-done': '文章尚未完成事件聚类，不能推送',
      'ai-not-done': '代表文章尚未完成 AI 分析，不能推送',
      'source-deleted': '代表文章来源已删除，不能推送',
    };
    return emptyPushResult(mode, 'failed', messages[releaseBlock]);
  }

  if (mode === 'repush_all' && !options.confirmRisk) {
    return emptyPushResult(mode, 'failed', '完整重新推送会再次发送已成功目标，需要显式风险确认');
  }

  if (mode === 'retry_failed' && !event.pushedAt && event.nextPushRetryAt && event.nextPushRetryAt > new Date()) {
    return emptyPushResult(mode, 'failed', `推送重试等待中，可重试时间: ${event.nextPushRetryAt.toISOString()}`);
  }

  if (mode === 'normal' || mode === 'retry_failed') {
    if (event.pushBlockedReason) {
      return emptyPushResult(mode, 'failed', '事件存在人工或系统推送阻断，需人工确认后处理');
    }
    if (isTechnicalStageIgnored(article, 'push')) {
      return emptyPushResult(mode, 'failed', '文章已忽略推送技术异常，不参与自动推送；可人工确认后强制推送');
    }
    if (article.isAd) {
      return emptyPushResult(mode, 'failed', '软文不参与自动推送，可人工确认后强制推送');
    }
    const settings = await readPushSettings();
    if (settings.pushMode === 'off') {
      return emptyPushResult(mode, 'failed', '当前推送模式已关闭');
    }
    const genericThresholdPassed = article.score >= settings.minScore && article.relevance >= settings.minRelevance;
    if (!genericThresholdPassed && !isSiteValueAutoEligible(event, article, settings)) {
      return emptyPushResult(mode, 'failed', '文章未达到推送阈值，且不满足选址补充分支资格');
    }
  }

  const configs = await getWebhookConfigs();
  const enabled = Array.from(
    new Map(
      configs
        .filter((c) => c.enabled && c.url.trim() !== '')
        .map((c) => [c.url.trim(), { ...c, url: c.url.trim() }]),
    ).values(),
  );
  if (enabled.length === 0) {
    return emptyPushResult(mode, 'no_webhooks', '没有配置启用的 Feishu Webhook URL');
  }

  const targets = await Promise.all(enabled.map((config) => resolvePushTarget(config)));
  const targetByUrl = new Map(targets.map((target, index) => [enabled[index].url, target]));

  const cVersion = contentVersion(article);
  const targetStates = await getPushTargetStates(eventId);
  const restrictedTargetIds = (mode === 'manual_force' || mode === 'repush_all')
    && options.targetIds && options.targetIds.length > 0
    ? new Set(options.targetIds)
    : null;
  const selectedUrls = new Set(targetStates.filter((target) => {
    if (restrictedTargetIds && (!target.targetId || !restrictedTargetIds.has(target.targetId))) return false;
    if (target.latestStatus === 'sending') return false;
    if (mode === 'repush_all') return true;
    if (mode === 'retry_failed') return target.latestStatus === 'failure';
    if (mode === 'manual_force') return target.latestStatus !== 'success';
    if (target.latestStatus === 'unknown') return false;
    if (target.latestStatus === 'success') return false;
    // 新增/恢复的 Webhook 不自动补推已推送过的历史 Event。
    if (event.pushedAt && target.latestStatus === 'never_attempted') return false;
    return true;
  }).map((target) => target.webhookUrl));

  if (mode === 'normal' && targetStates.some((target) => target.latestStatus === 'unknown')) {
    return emptyPushResult(mode, 'failed', '存在投递结果未知的目标，需要人工强制推送确认', enabled.length);
  }
  if ((mode === 'normal' || mode === 'retry_failed') && targetStates.some((target) => target.latestStatus === 'sending')) {
    return emptyPushResult(mode, 'failed', '存在正在投递的目标，请等待本轮投递结束', enabled.length);
  }
  if (restrictedTargetIds && selectedUrls.size === 0) {
    return emptyPushResult(mode, 'failed', '指定的推送目标不存在、未启用或已成功，无法补发', enabled.length);
  }
  if (mode === 'retry_failed' && selectedUrls.size === 0) {
    return emptyPushResult(mode, 'failed', '当前没有失败的推送目标', enabled.length);
  }
  if (mode === 'manual_force') {
    const unknownSelected = targetStates.some((target) =>
      target.latestStatus === 'unknown' && selectedUrls.has(target.webhookUrl));
    if (unknownSelected && !options.confirmUnknown) {
      return emptyPushResult(mode, 'failed', '存在结果未知的目标，需要人工显式确认后才能强制推送', enabled.length);
    }
  }

  // 发送前重复检查：normal 与 retry_failed 都不能绕过有效重复阻断；
  // 只按当前目标阻断（命中重复成功目标），不误拦尚未向该目标发送的新事件。
  let duplicateBlockedUrls = new Set<string>();
  if ((mode === 'normal' || mode === 'retry_failed') && selectedUrls.size > 0) {
    const duplicate = await findRecentPushedEventDuplicate(article.id, eventId);
    if (duplicate) {
      const duplicateStates = (await getPushTargetStatesForEvents([duplicate.eventId])).get(duplicate.eventId) ?? [];
      const stateByUrl = new Map(duplicateStates.map((state) => [state.webhookUrl, state]));
      const hasAnyLedger = duplicateStates.some((state) => state.latestStatus !== 'never_attempted');
      const blocked = new Set<string>();
      for (const url of selectedUrls) {
        const state = stateByUrl.get(url);
        if (state?.latestStatus === 'success') blocked.add(url);
        else if (!hasAnyLedger) blocked.add(url); // 历史 pushedAt 无 ledger：保守按全目标已发送处理。
      }
      if (blocked.size > 0) {
        await assertWorkerCanWrite(signal);
        await db.event.update({
          where: { id: eventId },
          data: {
            pushBlockedReason: 'duplicate',
            pushBlockedAt: new Date(),
            pushBlockedBy: `system:duplicate:${duplicate.eventId}`,
            ...(selectedUrls.size === blocked.size ? { nextPushRetryAt: null } : {}),
          },
        });
        duplicateBlockedUrls = blocked;
        for (const url of blocked) selectedUrls.delete(url);
        if (selectedUrls.size === 0) {
          return emptyPushResult(mode, 'failed', `疑似与最近已推送 Event 重复，已阻止推送（${duplicate.eventId}）`);
        }
      }
    }
  }

  if (mode === 'normal' && event.pushedAt && selectedUrls.size === 0) {
    return emptyPushResult(mode, 'completed', '该事件已完整推送', enabled.length);
  }
  if (mode === 'manual_force' && selectedUrls.size === 0) {
    const hasActiveSending = targetStates.some((target) => target.latestStatus === 'sending');
    if (hasActiveSending) {
      return emptyPushResult(mode, 'failed', '存在正在投递的目标，请等待本轮投递结束', enabled.length);
    }
    return emptyPushResult(mode, 'completed', '启用目标均已成功，无需强制推送', enabled.length);
  }
  if (mode === 'repush_all' && selectedUrls.size === 0) {
    return emptyPushResult(mode, 'failed', '存在正在投递的目标，请等待本轮投递结束', enabled.length);
  }

  const overrideData = mode === 'manual_force' || mode === 'repush_all'
    ? {
        pushOverrideReason: (options.reason || mode).slice(0, 200),
        pushOverrideBy: (options.actor || 'admin').slice(0, 100),
        pushOverrideAt: new Date(),
        pushBlockedReason: '',
        pushBlockedAt: null,
        pushBlockedBy: '',
      }
    : {};
  if ((mode === 'manual_force' || mode === 'repush_all')
    && isTechnicalStageIgnored(article, 'push')
    && typeof (db.article as unknown as { update?: unknown }).update === 'function') {
    await db.article.update({
      where: { id: article.id },
      data: withTechnicalStageIgnore(article, 'push', false),
    });
  }

  const urgency = getPushUrgency(article);
  const relatedArticles = (await getRelatedArticles(article.id, undefined, { visibility: 'pushed' })) ?? [];
  const card = buildFeishuCard(article, urgency, { relatedArticles });

  let attemptSucceeded = 0;
  let attemptFailed = 0;
  let attemptUnknown = 0;
  for (const config of enabled) {
    await assertWorkerCanWrite(signal);
    if (!selectedUrls.has(config.url)) continue;

    const target = targetByUrl.get(config.url);
    if (!target) continue;

    const latest = targetStates.find((state) => state.webhookUrl === config.url);
    const outcome = await pushToSingleTarget(
      eventId, article.id, target.id, config, cVersion, mode, card, signal, latest, options,
      { sourceId: article.sourceId ?? null, title: article.title ?? '', url: article.url ?? '' },
    );
    if (outcome === 'success') attemptSucceeded++;
    else if (outcome === 'failed') attemptFailed++;
    else if (outcome === 'unknown') attemptUnknown++;
  }

  const finalStates = await getPushTargetStates(eventId);
  const hasUnknown = finalStates.some((state) => state.latestStatus === 'unknown' || state.latestStatus === 'sending');
  const allSucceeded = mode === 'repush_all'
    ? attemptSucceeded > 0 && attemptSucceeded === selectedUrls.size && !hasUnknown
    : finalStates.length > 0 && finalStates.every((target) => target.latestStatus === 'success');
  const failedCount = selectedUrls.size - attemptSucceeded;
  const skipped = enabled.length - selectedUrls.size;
  await assertWorkerCanWrite(signal);

  if (allSucceeded) {
    await db.event.update({
      where: { id: eventId },
      data: {
        pushedAt: new Date(),
        nextPushRetryAt: null,
        pushRetryCount: 0,
        pushBlockedReason: '',
        pushBlockedAt: null,
        pushBlockedBy: '',
        ...overrideData,
      },
    });
    return {
      status: 'completed', mode, attempted: selectedUrls.size, succeeded: attemptSucceeded, failed: 0, skipped,
      message: duplicateBlockedUrls.size > 0
        ? `已完成 ${attemptSucceeded} 个目标投递；${duplicateBlockedUrls.size} 个重复目标已阻断`
        : `已完成 ${selectedUrls.size} 个目标投递`,
    };
  }

  const realFailed = attemptFailed > 0 || finalStates.some((state) => state.latestStatus === 'failure');
  const nextRetryCount = (event.pushRetryCount ?? 0) + (realFailed ? 1 : 0);
  const blockedReason = hasUnknown
    ? 'unknown_result'
    : duplicateBlockedUrls.size > 0
      ? 'duplicate'
      : '';
  const manualOnly = Boolean(event.pushedAt)
    || nextRetryCount >= PUSH_MAX_RETRIES
    || Boolean(blockedReason)
    || !realFailed;
  await db.event.update({
    where: { id: eventId },
    data: {
      pushRetryCount: nextRetryCount,
      nextPushRetryAt: manualOnly ? null : new Date(Date.now() + PUSH_RETRY_DELAY_MS),
      ...(blockedReason ? {
        pushBlockedReason: blockedReason,
        pushBlockedAt: new Date(),
        pushBlockedBy: blockedReason === 'unknown_result' ? 'system:unknown' : `system:${blockedReason}`,
      } : {}),
      ...overrideData,
    },
  });

  if (attemptSucceeded > 0) {
    return {
      status: 'partial', mode, attempted: selectedUrls.size, succeeded: attemptSucceeded, failed: failedCount, skipped,
      message: `${attemptSucceeded} 成功, ${failedCount} 失败`,
    };
  }
  if (hasUnknown && attemptUnknown > 0) {
    return {
      status: 'failed', mode, attempted: selectedUrls.size, succeeded: 0, failed: failedCount, skipped,
      message: `投递结果未知（${attemptUnknown} 个目标），需要人工确认`,
    };
  }
  return {
    status: 'failed', mode, attempted: selectedUrls.size, succeeded: 0, failed: failedCount, skipped,
    message: duplicateBlockedUrls.size > 0
      ? `疑似与最近已推送 Event 重复，已阻止 ${duplicateBlockedUrls.size} 个目标`
      : `全部 ${failedCount} 个 Webhook 推送失败`,
  };
}

function emptyPushResult(mode: PushDeliveryMode, status: PushArticleResult['status'], message: string, skipped = 0): PushArticleResult {
  return { status, mode, attempted: 0, succeeded: 0, failed: 0, skipped, message };
}

type SingleTargetOutcome = 'success' | 'failed' | 'unknown' | 'skipped';

/**
 * Push to a single target using the PushDelivery ledger.
 * 活跃 sending 在任何模式/内容版本间互斥；先检查再领取。
 */
async function pushToSingleTarget(
  eventId: string,
  representativeArticleId: string,
  targetId: string,
  config: WebhookConfig,
  contentVersionStr: string,
  mode: PushDeliveryMode,
  card: Record<string, unknown>,
  signal?: AbortSignal,
  latest?: PushTargetState,
  options: PushEventOptions = {},
  articleMeta: { sourceId: string | null; title: string; url: string } = { sourceId: null, title: '', url: '' },
): Promise<SingleTargetOutcome> {
  const deliveryModel = db.pushDelivery as unknown as {
    findFirst?: (args: unknown) => Promise<{ id: string } | null>;
  };
  const activeSending = typeof deliveryModel.findFirst === 'function'
    ? await deliveryModel.findFirst({
        where: {
          eventId,
          targetId,
          status: 'sending',
          leaseExpiresAt: { gt: new Date() },
        },
        select: { id: true, mode: true, contentVersion: true, leaseExpiresAt: true },
      })
    : null;
  if (activeSending) return 'skipped';

  const idempotencyKey = `${eventId}:${targetId}:${contentVersionStr}:${mode}`;
  const leaseOwner = getDeliveryLeaseOwner();
  const leaseExpiresAt = new Date(Date.now() + DELIVERY_LEASE_DURATION_MS);

  // Ensure the unique ledger row exists without overwriting an active owner.
  const delivery = await db.pushDelivery.upsert({
    where: { eventId_targetId_contentVersion_mode: { eventId, targetId, contentVersion: contentVersionStr, mode } },
    create: {
      eventId,
      targetId,
      representativeArticleId,
      contentVersion: contentVersionStr,
      mode,
      status: 'sending',
      idempotencyKey,
      attempt: 1,
      leaseOwner,
      leaseExpiresAt,
    },
    update: {},
  });

  const ownsCreatedDelivery = delivery.status === 'sending' && delivery.leaseOwner === leaseOwner;
  if (!ownsCreatedDelivery) {
    const retryableStatuses =
      mode === 'repush_all'
        ? ['pending', 'failed', 'unknown', 'succeeded']
        : mode === 'manual_force'
          ? ['pending', 'failed', 'unknown']
          : ['pending', 'failed'];
    const claimed = await db.pushDelivery.updateMany({
      where: {
        eventId,
        targetId,
        contentVersion: contentVersionStr,
        mode,
        attempt: { lt: PUSH_DELIVERY_MAX_ATTEMPTS },
        OR: [
          { status: { in: retryableStatuses } },
          // 同版本旧账本仅在另一次明确失败之后才可重领，排除并发更新及未知结果。
          ...(latest?.latestStatus === 'failure' && latest.latestUpdatedAt ? [{
            status: 'succeeded',
            updatedAt: { lt: latest.latestUpdatedAt },
          }] : []),
          ...((mode === 'manual_force' || mode === 'repush_all') ? [{
            status: 'sending',
            OR: [
              { leaseExpiresAt: null },
              { leaseExpiresAt: { lt: new Date() } },
            ],
          }] : []),
        ],
      },
      data: {
        status: 'sending',
        representativeArticleId,
        attempt: { increment: 1 },
        lastError: '',
        leaseOwner,
        leaseExpiresAt,
        completedAt: null,
      },
    });
    if (claimed.count === 0) return 'skipped';
  }

  // Send to webhook
  let result: SingleWebhookPushResult;
  try {
    await assertWorkerCanWrite(signal);
  } catch (error) {
    // 尚未发起外部请求，不应记成远端结果未知；只释放本轮领取的记录。
    try {
      await db.pushDelivery.updateMany({
        where: { idempotencyKey, status: 'sending', leaseOwner },
        data: { status: 'pending', leaseOwner: '', leaseExpiresAt: null, completedAt: null },
      });
    } catch (releaseError) {
      console.error('[push] failed to release unsent delivery:', releaseError);
    }
    throw error;
  }
  try {
    result = await sendFeishuWebhook(config, card, signal);
  } catch (error) {
    await markDeliveryUnknown(idempotencyKey, leaseOwner, error, '投递被中断，远端结果未知；需要人工确认');
    throw error;
  }

  if (result.unknown) {
    await markDeliveryUnknown(idempotencyKey, leaseOwner, result.errorMessage, result.errorMessage || '远端投递结果未知');
    return 'unknown';
  }

  const overrideReason = mode === 'manual_force' || mode === 'repush_all' ? (options.reason || mode) : '';
  if (result.ok) {
    try {
      const settled = await db.pushDelivery.updateMany({
        where: { idempotencyKey, status: 'sending', leaseOwner },
        data: { status: 'succeeded', sentAt: new Date(), completedAt: new Date(), leaseOwner: '', leaseExpiresAt: null },
      });
      if (settled.count === 0) return 'skipped';
    } catch (error) {
      await markDeliveryUnknown(idempotencyKey, leaseOwner, error);
      return 'unknown';
    }
    try {
      await db.pushLog.create({
        data: {
          eventId,
          representativeArticleId,
          targetId,
          status: 'success',
          retryCount: result.retryCount,
          webhookRemark: config.remark,
          sourceId: articleMeta.sourceId,
          articleTitle: articleMeta.title,
          articleUrl: articleMeta.url,
          mode,
          overrideReason,
        },
      });
    } catch (error) {
      // PushDelivery 已经是当前状态事实源，历史日志写失败不能把成功降级为 unknown。
      console.error('[push] failed to write success PushLog:', error);
    }
    return 'success';
  }

  try {
    await db.pushDelivery.updateMany({
      where: { idempotencyKey, status: 'sending', leaseOwner },
      data: {
        status: 'failed',
        lastError: (result.errorMessage ?? 'Push request failed').slice(0, 1000),
        completedAt: new Date(),
        leaseOwner: '',
        leaseExpiresAt: null,
      },
    });
  } catch (error) {
    console.error('[push] failed to record failed delivery:', error);
  }
  try {
    await db.pushLog.create({
      data: {
        eventId,
        representativeArticleId,
        targetId,
        status: 'failure',
        errorMessage: result.errorMessage ?? 'Push request failed',
        retryCount: result.retryCount,
        webhookRemark: config.remark,
        sourceId: articleMeta.sourceId,
        articleTitle: articleMeta.title,
        articleUrl: articleMeta.url,
        mode,
        overrideReason,
      },
    });
  } catch (error) {
    console.error('[push] failed to write failure PushLog:', error);
  }
  return 'failed';
}

function getDeliveryLeaseOwner(): string {
  const host = typeof process !== 'undefined' && process.env?.HOSTNAME ? process.env.HOSTNAME : 'local';
  const pid = typeof process !== 'undefined' && process.pid ? process.pid : 0;
  return `push:${host}:${pid}:${Math.random().toString(36).slice(2)}`;
}

async function markDeliveryUnknown(
  idempotencyKey: string,
  leaseOwner: string,
  error: unknown,
  reason = 'DB write failed after successful webhook delivery',
): Promise<void> {
  try {
    await db.pushDelivery.updateMany({
      where: { idempotencyKey, status: 'sending', leaseOwner },
      data: {
        status: 'unknown',
        lastError: reason.slice(0, 1000),
        completedAt: new Date(),
        leaseOwner: '',
        leaseExpiresAt: null,
      },
    });
  } catch (markError) {
    console.error('[push] failed to mark delivery as unknown:', error, markError);
  }
}
