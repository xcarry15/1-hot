import { db } from '@/lib/db';
import { getWebhookConfigs } from '@/lib/settings';
import { computeLegacyPushTargetHash, computePushTargetHash } from '@/lib/push/target-identity';

export type DeliveryTargetStatus = 'success' | 'failure' | 'never_attempted' | 'unknown' | 'sending';

export interface DeliverySummaryCounts {
  enabled: number;
  success: number;
  failure: number;
  unknown: number;
  sending: number;
  neverAttempted: number;
}

export type DeliverySummaryStatus =
  | 'complete'
  | 'partial'
  | 'failed'
  | 'unknown'
  | 'sending'
  | 'never_attempted'
  | 'history_only'
  | 'no_targets';

export interface EventDeliverySummary {
  status: DeliverySummaryStatus;
  label: string;
  reason: string;
  currentComplete: boolean;
  historySent: boolean;
  counts: DeliverySummaryCounts;
}

/**
 * 三类口径统一摘要：
 * - currentComplete：当前启用且非空目标各自最新投递全部成功；
 * - historySent：曾向任意目标成功（含停用/删除目标）或历史 pushedAt；
 * - 自动资格仍由 push policy 单独判断，不能从这里推导。
 */
export function summarizeDeliveryStates(
  states: ReadonlyArray<{ latestStatus: DeliveryTargetStatus }>,
  options: { historySent?: boolean } = {},
): EventDeliverySummary {
  const counts: DeliverySummaryCounts = {
    enabled: states.length,
    success: 0,
    failure: 0,
    unknown: 0,
    sending: 0,
    neverAttempted: 0,
  };
  for (const state of states) {
    if (state.latestStatus === 'success') counts.success++;
    else if (state.latestStatus === 'failure') counts.failure++;
    else if (state.latestStatus === 'unknown') counts.unknown++;
    else if (state.latestStatus === 'sending') counts.sending++;
    else counts.neverAttempted++;
  }
  const historySent = options.historySent === true || counts.success > 0;
  const base = { historySent, counts, currentComplete: false };

  if (counts.enabled === 0) {
    return {
      ...base,
      status: historySent ? 'history_only' : 'no_targets',
      label: historySent ? '历史已发送，当前未配置启用目标' : '无启用目标',
      reason: historySent ? '历史发送仅作历史事实，不等于当前完成' : '当前没有启用的推送目标',
    };
  }
  if (counts.success === counts.enabled) {
    return {
      ...base,
      status: 'complete',
      currentComplete: true,
      label: `当前完成（${counts.success}/${counts.enabled} 全部成功）`,
      reason: '',
    };
  }
  if (counts.unknown > 0) {
    return {
      ...base,
      status: 'unknown',
      label: `结果未知（${counts.unknown}/${counts.enabled} 需人工确认）`,
      reason: '存在投递结果未知的目标，需要人工确认',
    };
  }
  if (counts.sending > 0) {
    return {
      ...base,
      status: 'sending',
      label: `投递进行中（${counts.sending}/${counts.enabled}）`,
      reason: '存在租约内正在投递的目标，不自动重发',
    };
  }
  if (counts.success > 0) {
    const pending = counts.neverAttempted;
    return {
      ...base,
      status: 'partial',
      label: pending > 0
        ? `部分成功（${counts.success}/${counts.enabled}，${pending} 个待发送）`
        : `部分成功（${counts.success}/${counts.enabled}，${counts.failure} 个失败）`,
      reason: '当前启用目标尚未全部成功',
    };
  }
  if (counts.failure > 0 && counts.neverAttempted === 0) {
    return {
      ...base,
      status: 'failed',
      label: `失败（0/${counts.enabled}）`,
      reason: '当前启用目标均投递失败',
    };
  }
  if (counts.failure > 0) {
    return {
      ...base,
      status: 'failed',
      label: `失败/待发送（0/${counts.enabled}，${counts.neverAttempted} 个待发送）`,
      reason: '存在失败及尚未尝试的启用目标',
    };
  }
  if (historySent) {
    return {
      ...base,
      status: 'history_only',
      label: '历史已发送，当前启用目标待发送',
      reason: '历史发送不能代替当前启用目标的投递状态',
    };
  }
  return {
    ...base,
    status: 'never_attempted',
    label: `待发送（0/${counts.enabled}）`,
    reason: '当前启用目标均尚未投递',
  };
}

export function statusFromDelivery(
  status: string,
  leaseExpiresAt: Date | null,
  now: Date,
): DeliveryTargetStatus {
  if (status === 'succeeded') return 'success';
  if (status === 'failed') return 'failure';
  if (status === 'unknown') return 'unknown';
  if (status === 'sending') {
    return leaseExpiresAt && leaseExpiresAt.getTime() > now.getTime() ? 'sending' : 'unknown';
  }
  return 'never_attempted';
}

/** 当前启用目标集合（含 URL 哈希解析出的现有 targetId）。 */
export async function getEnabledPushTargetIds(client: typeof db = db): Promise<string[]> {
  const configs = await getWebhookConfigs().catch(() => []);
  const urls = [...new Set(configs
    .filter((config) => config.enabled && config.url.trim())
    .map((config) => config.url.trim()))];
  if (urls.length === 0) return [];
  const hashes = urls.flatMap((url) => [computePushTargetHash(url), computeLegacyPushTargetHash(url)]);
  const targets = await client.pushTarget.findMany({
    where: { urlHash: { in: hashes } },
    select: { id: true },
  }).catch(() => []);
  return [...new Set(targets.map((target) => target.id))];
}
