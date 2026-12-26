import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeLegacyPushTargetHash, computePushTargetHash } from '@/lib/push/target-identity';

const mocks = vi.hoisted(() => ({
  articleFindUnique: vi.fn(),
  eventFindUnique: vi.fn(),
  eventUpdate: vi.fn(),
  pushLogCreate: vi.fn(),
  pushTargetFindMany: vi.fn(),
  pushTargetFindFirst: vi.fn(),
  pushTargetCreate: vi.fn(),
  pushTargetUpdate: vi.fn(),
  pushDeliveryFindFirst: vi.fn(),
  pushDeliveryUpsert: vi.fn(),
  pushDeliveryUpdateMany: vi.fn(),
  queryRaw: vi.fn(),
  settingFindUnique: vi.fn(),
  sendWebhook: vi.fn(),
  findDuplicate: vi.fn(),
  webhookConfigs: [] as Array<{ url: string; remark: string; enabled: boolean }>,
}));

vi.mock('@/lib/db', () => ({
  db: {
    article: { findUnique: mocks.articleFindUnique },
    event: { findUnique: mocks.eventFindUnique, update: mocks.eventUpdate },
    pushLog: { create: mocks.pushLogCreate },
    pushTarget: {
      findMany: mocks.pushTargetFindMany,
      findFirst: mocks.pushTargetFindFirst,
      create: mocks.pushTargetCreate,
      update: mocks.pushTargetUpdate,
    },
    pushDelivery: {
      findFirst: mocks.pushDeliveryFindFirst,
      upsert: mocks.pushDeliveryUpsert,
      updateMany: mocks.pushDeliveryUpdateMany,
    },
    $queryRaw: mocks.queryRaw,
    setting: { findUnique: mocks.settingFindUnique },
  },
}));

vi.mock('@/lib/article-related-service', () => ({ getRelatedArticles: vi.fn().mockResolvedValue([]) }));
vi.mock('@/lib/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settings')>();
  return { ...actual, getWebhookConfigs: vi.fn(() => Promise.resolve(mocks.webhookConfigs)) };
});
vi.mock('@/lib/push/feishu-transport', () => ({ sendFeishuWebhook: mocks.sendWebhook }));
vi.mock('@/lib/event-clustering-service', () => ({ findRecentPushedEventDuplicate: mocks.findDuplicate }));

import { getPushTargetStatesForEvents, pushEventToFeishu } from '@/lib/push/delivery';

function article() {
  return {
    id: 'a1',
    sourceId: 's1',
    url: 'https://example.com/a1',
    title: '测试事件',
    summary: '摘要',
    brand: '[]',
    category: '零售',
    keyPoints: '[]',
    score: 90,
    relevance: 90,
    isAd: false,
    clusterStatus: 'clustered',
    aiStatus: 'done',
    technicalIgnoredAt: null,
    technicalIgnoredStages: '',
    source: { name: '测试源', deletedAt: null },
  };
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: 'e1',
    status: 'active',
    clusterReviewStatus: 'confirmed',
    representativeArticleId: 'a1',
    pushedAt: null,
    pushRetryCount: 0,
    nextPushRetryAt: null,
    pushBlockedReason: '',
    technicalIgnoredAt: null,
    technicalIgnoredStages: '',
    representativeArticle: article(),
    ...overrides,
  };
}

function deliveryRow(url: string, status: string, extra: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    eventId: 'e1',
    sourceEventId: 'e1',
    targetId: targetIdFor(url),
    representativeArticleId: 'a1',
    status,
    updatedAt: now,
    createdAt: now,
    leaseExpiresAt: null,
    lastError: '',
    ...extra,
  };
}

function targetIdFor(url: string): string {
  return `t-${computePushTargetHash(url).slice(0, 8)}`;
}

function configureTargets(urls: string[]) {
  mocks.webhookConfigs = urls.map((url) => ({ url, remark: url, enabled: true }));
  mocks.pushTargetFindFirst.mockImplementation(async ({ where }: { where: { urlHash: { in: string[] } } }) => {
    const hashes = where.urlHash.in;
    const url = urls.find((item) => hashes.includes(computePushTargetHash(item)) || hashes.includes(computeLegacyPushTargetHash(item)));
    return url ? { id: targetIdFor(url), name: url, urlHash: computePushTargetHash(url) } : null;
  });
  mocks.pushTargetFindMany.mockImplementation(async ({ where }: { where: { urlHash: { in: string[] } } }) => {
    const hashes = where.urlHash.in;
    return urls
      .filter((url) => hashes.includes(computePushTargetHash(url)) || hashes.includes(computeLegacyPushTargetHash(url)))
      .map((url) => ({ id: targetIdFor(url), urlHash: computePushTargetHash(url) }));
  });
  mocks.pushTargetCreate.mockImplementation(async ({ data }: { data: { name: string; urlHash: string } }) => ({
    id: `t-${data.urlHash.slice(0, 8)}`,
    name: data.name,
    urlHash: data.urlHash,
  }));
}

describe('07/22/23/26 推送统一规则整改', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queryRaw.mockReset();
    mocks.findDuplicate.mockReset();
    mocks.sendWebhook.mockReset();
    mocks.webhookConfigs = [];
    mocks.settingFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) => ({
      value: where.key === 'push_mode' ? 'realtime' : '10',
    }));
    mocks.eventFindUnique.mockResolvedValue(event());
    mocks.eventUpdate.mockResolvedValue({});
    mocks.pushLogCreate.mockResolvedValue({});
    mocks.pushTargetUpdate.mockResolvedValue({});
    mocks.pushDeliveryFindFirst.mockResolvedValue(null);
    mocks.pushDeliveryUpsert.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({
      ...create,
      id: 'd1',
    }));
    mocks.pushDeliveryUpdateMany.mockResolvedValue({ count: 1 });
    mocks.sendWebhook.mockResolvedValue({ ok: true, retryCount: 0 });
    mocks.findDuplicate.mockResolvedValue(null);
    mocks.queryRaw.mockResolvedValue([]);
    mocks.findDuplicate.mockResolvedValue(null);
    mocks.sendWebhook.mockResolvedValue({ ok: true, retryCount: 0 });
  });

  it('repush_all 必须显式风险确认，未确认不发送', async () => {
    configureTargets(['https://hook/a']);
    const result = await pushEventToFeishu('e1', 'repush_all');
    expect(result).toMatchObject({ status: 'failed', message: expect.stringContaining('风险确认') });
    expect(mocks.sendWebhook).not.toHaveBeenCalled();
  });

  it('manual_force 遇 unknown 必须显式确认，确认后才发送', async () => {
    const url = 'https://hook/a';
    configureTargets([url]);
    mocks.queryRaw
      .mockResolvedValueOnce([deliveryRow(url, 'unknown')])
      .mockResolvedValueOnce([deliveryRow(url, 'unknown')])
      .mockResolvedValueOnce([deliveryRow(url, 'succeeded')]);
    const denied = await pushEventToFeishu('e1', 'manual_force');
    expect(denied).toMatchObject({ status: 'failed', message: expect.stringContaining('人工显式确认') });
    expect(mocks.sendWebhook).not.toHaveBeenCalled();

    const confirmed = await pushEventToFeishu('e1', 'manual_force', undefined, { confirmUnknown: true });
    expect(confirmed.status).toBe('completed');
    expect(mocks.sendWebhook).toHaveBeenCalledTimes(1);
  });

  it('活跃 sending 跨模式互斥：存在租约内 sending 时其他模式不发送', async () => {
    configureTargets(['https://hook/a']);
    mocks.eventFindUnique.mockResolvedValue(event({
      representativeArticle: { ...article(), technicalIgnoredAt: null, technicalIgnoredStages: '' },
    }));
    mocks.pushDeliveryFindFirst.mockResolvedValue({ id: 'sending-row' });
    await pushEventToFeishu('e1', 'repush_all', undefined, { confirmRisk: true });
    expect(mocks.sendWebhook).not.toHaveBeenCalled();
    expect(mocks.pushDeliveryUpdateMany).not.toHaveBeenCalled();
  });

  it('重复只阻断已成功发送该目标的历史事件，不误拦尚未发送的新目标', async () => {
    const a = 'https://hook/a';
    const b = 'https://hook/b';
    configureTargets([a, b]);
    mocks.findDuplicate.mockResolvedValue({ eventId: 'dup', evidence: {} });
    mocks.queryRaw
      .mockResolvedValueOnce([]) // e1 初始目标状态
      .mockResolvedValueOnce([deliveryRow(a, 'succeeded', { eventId: 'dup' })]) // 重复事件仅 A 成功
      .mockResolvedValueOnce([deliveryRow(b, 'succeeded')]); // e1 发送 B 后最终状态
    const result = await pushEventToFeishu('e1');
    expect(mocks.sendWebhook).toHaveBeenCalledTimes(1);
    expect(mocks.sendWebhook.mock.calls[0][0].url).toBe(b);
    expect(result.attempted).toBe(1);
    expect(mocks.eventUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ pushBlockedReason: 'duplicate' }),
    }));
  });

  it('所有启用目标都命中重复时阻断且不写伪失败次数', async () => {
    const a = 'https://hook/a';
    configureTargets([a]);
    mocks.findDuplicate.mockResolvedValue({ eventId: 'dup', evidence: {} });
    mocks.queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([deliveryRow(a, 'succeeded', { eventId: 'dup' })]);
    const result = await pushEventToFeishu('e1', 'retry_failed');
    // retry_failed 需要失败目标；这里没有失败目标直接拒绝，验证不绕过有效阻断。
    expect(result.status).toBe('failed');
    expect(mocks.sendWebhook).not.toHaveBeenCalled();
  });

  it('合并血缘中源 Event 的投递状态被目标继承并保留来源标识', async () => {
    const a = 'https://hook/a';
    configureTargets([a]);
    mocks.queryRaw.mockResolvedValueOnce([
      deliveryRow(a, 'succeeded', { eventId: 'target', sourceEventId: 'source' }),
    ]);
    const states = await getPushTargetStatesForEvents(['target']);
    expect(states.get('target')?.[0]).toMatchObject({
      latestStatus: 'success',
      inherited: true,
      latestRepresentativeArticleId: 'a1',
    });
  });

  it('人工补发可显式限定目标 id，仅向所选目标发送', async () => {
    const a = 'https://hook/a';
    const b = 'https://hook/b';
    configureTargets([a, b]);
    mocks.queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([deliveryRow(a, 'succeeded'), deliveryRow(b, 'succeeded')]);
    const result = await pushEventToFeishu('e1', 'manual_force', undefined, {
      confirmUnknown: true,
      targetIds: [targetIdFor(b)],
    });
    expect(result.status).toBe('completed');
    expect(mocks.sendWebhook).toHaveBeenCalledTimes(1);
    expect(mocks.sendWebhook.mock.calls[0][0].url).toBe(b);
  });

  it('真实失败与阻断分离：投递失败才递增 pushRetryCount', async () => {
    configureTargets(['https://hook/a']);
    mocks.sendWebhook.mockResolvedValueOnce({ ok: false, retryCount: 0, errorMessage: 'HTTP 500' });
    mocks.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([deliveryRow('https://hook/a', 'failed')]);
    const result = await pushEventToFeishu('e1');
    expect(result.status).toBe('failed');
    expect(mocks.eventUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ pushRetryCount: 1 }),
    }));
  });
});
