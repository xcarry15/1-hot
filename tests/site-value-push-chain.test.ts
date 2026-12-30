import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/db');

const sendFeishuWebhookMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/push/feishu-transport', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/push/feishu-transport')>(),
  sendFeishuWebhook: sendFeishuWebhookMock,
}));

const projectRoot = path.resolve(__dirname, '..');
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'hot-site-push-chain-'));
const databaseUrl = `file:${path.join(temporaryDirectory, 'push-chain.db')}`;
let db: PrismaClient;
let pushPolicy: typeof import('@/lib/push/policy');
let pushDelivery: typeof import('@/lib/push/delivery');
let siteService: typeof import('@/lib/site-selection/service');
let buildSiteValueUpdateFromArticle: typeof import('@/lib/site-selection/persist').buildSiteValueUpdateFromArticle;
let pushLogService: typeof import('@/lib/score-policy-service');
let webhookCodec: typeof import('@/contracts/webhook');
let settingsCrypto: typeof import('@/lib/settings-crypto');

beforeAll(async () => {
  writeFileSync(path.join(temporaryDirectory, 'push-chain.db'), '');
  execFileSync(process.execPath, [path.join(projectRoot, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: projectRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    timeout: 60_000,
  });
  vi.stubEnv('DATABASE_URL', databaseUrl);
  vi.stubEnv('SETTINGS_ENCRYPTION_KEY', 'push-chain-test-key');
  ({ db } = await import('@/lib/db'));
  pushPolicy = await import('@/lib/push/policy');
  pushDelivery = await import('@/lib/push/delivery');
  siteService = await import('@/lib/site-selection/service');
  ({ buildSiteValueUpdateFromArticle } = await import('@/lib/site-selection/persist'));
  pushLogService = await import('@/lib/score-policy-service');
  webhookCodec = await import('@/contracts/webhook');
  settingsCrypto = await import('@/lib/settings-crypto');
}, 90_000);

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

const CUTOFF = new Date('2026-12-30T00:00:00.000Z');

beforeEach(async () => {
  sendFeishuWebhookMock.mockReset();
  await db.pushDelivery.deleteMany();
  await db.pushLog.deleteMany();
  await db.pushTarget.deleteMany();
  await db.event.updateMany({ data: { representativeArticleId: null, mergedIntoId: null } });
  await db.article.deleteMany();
  await db.event.deleteMany();
  await db.source.deleteMany();
  await db.setting.deleteMany();
});

async function configurePush(options: {
  siteEnabled?: boolean;
  siteActivatedAt?: Date | null;
  webhooks?: Array<{ url: string; remark: string; enabled?: boolean }>;
  minScore?: number;
  minRelevance?: number;
  pushMode?: string;
} = {}) {
  const webhooks = options.webhooks ?? [{ url: 'https://example.com/hook-a', remark: 'A', enabled: true }];
  const raw = webhookCodec.serializeWebhookConfigsForServer(
    webhookCodec.parseWebhookConfigsForServer(JSON.stringify(webhooks)),
  );
  const storedWebhook = settingsCrypto.encryptWebhookConfigsForStorage(raw);
  const entries: Array<[string, string]> = [
    ['feishu_webhook_url', storedWebhook],
    ['push_mode', options.pushMode ?? 'realtime'],
    ['push_min_score', String(options.minScore ?? 75)],
    ['push_min_relevance', String(options.minRelevance ?? 70)],
    ['site_value_auto_push_enabled', options.siteEnabled ? 'true' : 'false'],
    ['site_value_activated_at', options.siteActivatedAt ? String(options.siteActivatedAt.getTime()) : ''],
  ];
  for (const [key, value] of entries) {
    await db.setting.upsert({ where: { key }, update: { value }, create: { key, value } });
  }
}

async function createSiteEvent(id: string, options: {
  score?: number;
  relevance?: number;
  publicStatus?: string;
  articlePublicStatus?: string;
  createdAt?: Date;
  publicPublishedAt?: Date;
  publicEnabled?: boolean;
  sourceDeleted?: boolean;
  aiConfidence?: number;
  isAd?: boolean;
  technicalIgnoredStages?: string;
  pushBlockedReason?: string;
  siteValueRecommend?: boolean;
  siteValueAutoRecommend?: boolean;
  siteValueVersion?: string;
  publicDateKey?: string;
} = {}) {
  const sourceId = `s-${id}`;
  const now = new Date();
  await db.source.create({
    data: {
      id: sourceId,
      name: `源-${id}`,
      url: `https://example.com/${sourceId}`,
      publicEnabled: options.publicEnabled ?? true,
      deletedAt: options.sourceDeleted ? now : null,
    },
  });
  const title = `测试品牌在杭州正式开业${id}`;
  const content = '测试品牌在杭州万象城正式开业，门店数量达到10家。';
  const site = buildSiteValueUpdateFromArticle({
    title,
    cleanContent: content,
    brand: '["测试品牌"]',
    eventSubjects: '["测试品牌"]',
    eventAction: '正式开店',
    eventObject: '杭州新店',
    summary: '测试品牌杭州新店开业。',
    keyPoints: '["杭州新店开业"]',
    category: '零售',
    aiConfidence: options.aiConfidence ?? 90,
    contentScore: 80,
    eventScore: 75,
    relevance: options.relevance ?? 80,
    isAd: options.isAd ?? false,
    adProbability: options.isAd ? 90 : 5,
  });
  if (options.siteValueRecommend !== undefined || options.siteValueAutoRecommend !== undefined) {
    const parsed = JSON.parse(site.siteValueAssessment) as { recommend: boolean; autoRecommend: boolean };
    if (options.siteValueRecommend !== undefined) parsed.recommend = options.siteValueRecommend;
    if (options.siteValueAutoRecommend !== undefined) parsed.autoRecommend = options.siteValueAutoRecommend;
    else if (options.siteValueRecommend === false) parsed.autoRecommend = false;
    site.siteValueAssessment = JSON.stringify(parsed);
    site.siteValueRecommend = parsed.recommend;
    site.siteValueAutoRecommend = parsed.autoRecommend;
  }
  await db.article.create({
    data: {
      id: `a-${id}`,
      sourceId,
      url: `https://example.com/a/${id}`,
      title,
      cleanContent: content,
      brand: '["测试品牌"]',
      eventSubjects: '["测试品牌"]',
      eventAction: '正式开店',
      eventObject: '杭州新店',
      summary: '测试品牌杭州新店开业。',
      keyPoints: '["杭州新店开业"]',
      category: '零售',
      aiStatus: 'done',
      clusterStatus: 'clustered',
      fetchStatus: 'fetched',
      score: options.score ?? 60,
      relevance: options.relevance ?? 80,
      aiConfidence: options.aiConfidence ?? 90,
      isAd: options.isAd ?? false,
      adProbability: options.isAd ? 90 : 5,
      publicStatus: options.articlePublicStatus ?? 'published',
      publicPublishedAt: options.publicPublishedAt ?? new Date('2026-12-30T02:00:00Z'),
      technicalIgnoredAt: options.technicalIgnoredStages ? now : null,
      technicalIgnoredStages: options.technicalIgnoredStages ?? '',
      ...site,
      siteValueVersion: options.siteValueVersion ?? site.siteValueVersion,
    },
  });
  await db.event.create({
    data: {
      id: `e-${id}`,
      status: 'active',
      clusterReviewStatus: 'confirmed',
      publicStatus: options.publicStatus ?? 'published',
      publicPublishedAt: options.publicPublishedAt ?? new Date('2026-12-30T02:00:00Z'),
      publicDateKey: options.publicDateKey ?? '2026-12-30',
      firstSeenAt: options.createdAt ?? new Date('2026-12-30T02:00:00Z'),
      lastSeenAt: options.createdAt ?? new Date('2026-12-30T02:00:00Z'),
      createdAt: options.createdAt ?? new Date('2026-12-30T02:00:00Z'),
      pushedAt: null,
      pushBlockedReason: options.pushBlockedReason ?? '',
    },
  });
  await db.event.update({ where: { id: `e-${id}` }, data: { representativeArticleId: `a-${id}`, articleCount: 1 } });
  return { eventId: `e-${id}`, articleId: `a-${id}` };
}

describe('选址补充推送全链路（真实 SQLite + mock webhook）', () => {
  it('低综合分但满足选址补充资格：队列、预览、候选和最终发送一致成功', async () => {
    const { eventId } = await createSiteEvent('low-score', { score: 60, relevance: 80 });
    await configurePush({ siteEnabled: true, siteActivatedAt: CUTOFF });
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    await db.event.update({ where: { id: eventId }, data: { publicDateKey: todayKey } });
    sendFeishuWebhookMock.mockResolvedValue({ ok: true, retryCount: 0 });

    const settings = await pushPolicy.readPushSettings();
    expect(await pushPolicy.hasDuePushableEvent(settings)).toBe(true);
    expect(await pushPolicy.countPushableEvents(settings)).toBe(1);
    expect((await pushPolicy.findPushableEventBatch(settings)).map((row) => row.id)).toEqual([eventId]);
    await expect(pushLogService.previewPushDelivery(75, 70, 'realtime')).resolves.toMatchObject({
      pushable: 1, webhookCount: 1, willPush: 1,
    });
    const candidates = await siteService.loadSiteValueCandidates({ days: 7, limit: 20 });
    expect(candidates.items.map((item) => item.eventId)).toContain(eventId);

    const result = await pushDelivery.pushEventToFeishu(eventId, 'normal');
    expect(result.status).toBe('completed');
    expect(sendFeishuWebhookMock).toHaveBeenCalledTimes(1);
    const event = await db.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(event.pushedAt).not.toBeNull();
  });

  it('关闭开关恢复旧策略：低分补充事件拒绝且不发送；通用高分事件仍可发送', async () => {
    const low = await createSiteEvent('low-off', { score: 60, relevance: 80 });
    const generic = await createSiteEvent('generic-on', { score: 82, relevance: 80, siteValueRecommend: false });
    await configurePush({ siteEnabled: false, siteActivatedAt: null });
    sendFeishuWebhookMock.mockResolvedValue({ ok: true, retryCount: 0 });

    const settings = await pushPolicy.readPushSettings();
    expect(await pushPolicy.countPushableEvents(settings)).toBe(1);
    expect((await pushPolicy.findPushableEventBatch(settings)).map((row) => row.id)).toEqual([generic.eventId]);
    const lowResult = await pushDelivery.pushEventToFeishu(low.eventId, 'normal');
    expect(lowResult.status).toBe('failed');
    expect(sendFeishuWebhookMock).not.toHaveBeenCalled();
    const genericResult = await pushDelivery.pushEventToFeishu(generic.eventId, 'normal');
    expect(genericResult.status).toBe('completed');
    expect(sendFeishuWebhookMock).toHaveBeenCalledTimes(1);
  });

  it('撤回/来源禁用/低置信/广告/技术忽略/人工阻断/涉及水位前/旧版本均不能绕过最终门禁', async () => {
    const valid = await createSiteEvent('valid');
    const bad = await Promise.all([
      createSiteEvent('revoked', { publicStatus: 'revoked', articlePublicStatus: 'revoked' }),
      createSiteEvent('source-off', { publicEnabled: false }),
      createSiteEvent('source-deleted', { sourceDeleted: true }),
      createSiteEvent('low-conf', { aiConfidence: 60 }),
      createSiteEvent('ad', { isAd: true }),
      createSiteEvent('ignored', { technicalIgnoredStages: '|push|' }),
      createSiteEvent('blocked', { pushBlockedReason: 'manual' }),
      createSiteEvent('pre-cutoff', { createdAt: new Date('2026-12-29T02:00:00Z'), publicPublishedAt: new Date('2026-12-29T02:00:00Z') }),
      createSiteEvent('old-version', { siteValueVersion: 'site-value-v3' }),
      createSiteEvent('low-rel', { relevance: 65 }),
    ]);
    // 低置信/旧版本行强制保留 recommend=true，专门验证运行时安全门禁不是只靠评估结果。
    for (const id of ['low-conf', 'old-version']) {
      const row = bad.find((item) => item.eventId === `e-${id}`)!;
      const existing = await db.article.findUniqueOrThrow({ where: { id: row.articleId }, select: { siteValueAssessment: true } });
      const parsed = JSON.parse(existing.siteValueAssessment) as { recommend: boolean; autoRecommend: boolean };
      parsed.recommend = true;
      parsed.autoRecommend = true;
      await db.article.update({
        where: { id: row.articleId },
        data: {
          siteValueRecommend: true,
          siteValueAutoRecommend: true,
          siteValueAssessment: JSON.stringify(parsed),
        },
      });
    }
    await configurePush({ siteEnabled: true, siteActivatedAt: CUTOFF });
    sendFeishuWebhookMock.mockResolvedValue({ ok: true, retryCount: 0 });

    const settings = await pushPolicy.readPushSettings();
    expect(await pushPolicy.countPushableEvents(settings)).toBe(1);
    expect((await pushPolicy.findPushableEventBatch(settings)).map((row) => row.id)).toEqual([valid.eventId]);
    const candidateResult = await siteService.loadSiteValueCandidates({ days: 7, limit: 50 });
    const candidateIds = new Set(candidateResult.items.map((item) => item.eventId));
    expect(candidateIds.has(valid.eventId)).toBe(true);
    for (const badId of ['revoked', 'source-off', 'source-deleted', 'low-conf', 'ad', 'ignored', 'blocked', 'low-rel']) {
      expect(candidateIds.has(`e-${badId}`)).toBe(false);
    }
    const oldVersionCandidate = candidateResult.items.find((item) => item.eventId === 'e-old-version');
    expect(oldVersionCandidate).toMatchObject({
      siteRecommend: true,
      autoEligible: false,
      computedOnly: true,
    });

    for (const row of [valid, ...bad]) {
      const result = await pushDelivery.pushEventToFeishu(row.eventId, 'normal');
      if (row.eventId === valid.eventId) {
        expect(result.status).toBe('completed');
      } else {
        expect(result.status).toBe('failed');
        expect(sendFeishuWebhookMock).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('宽松人工推荐不等于严格自动资格：队列与最终发送拒绝，人工候选仍保留并标记', async () => {
    const { eventId } = await createSiteEvent('loose-only', {
      score: 60,
      relevance: 80,
      siteValueRecommend: true,
      siteValueAutoRecommend: false,
    });
    await configurePush({ siteEnabled: true, siteActivatedAt: CUTOFF });
    sendFeishuWebhookMock.mockResolvedValue({ ok: true, retryCount: 0 });
    const settings = await pushPolicy.readPushSettings();
    expect(await pushPolicy.countPushableEvents(settings)).toBe(0);
    expect(await pushPolicy.hasDuePushableEvent(settings)).toBe(false);
    expect(await pushPolicy.findPushableEventBatch(settings)).toEqual([]);

    const candidateResult = await siteService.loadSiteValueCandidates({ days: 7, limit: 50 });
    const candidate = candidateResult.items.find((item) => item.eventId === eventId);
    expect(candidate).toMatchObject({
      siteRecommend: true,
      autoRecommend: false,
      autoEligible: false,
    });

    const result = await pushDelivery.pushEventToFeishu(eventId, 'normal');
    expect(result.status).toBe('failed');
    expect(sendFeishuWebhookMock).not.toHaveBeenCalled();
  });

  it('两个目标部分失败后只重试失败目标，不因一个目标成功阻断也不重复发送成功目标', async () => {
    const { eventId } = await createSiteEvent('partial', { score: 62, relevance: 80 });
    await configurePush({
      siteEnabled: true,
      siteActivatedAt: CUTOFF,
      webhooks: [
        { url: 'https://example.com/hook-a', remark: 'A', enabled: true },
        { url: 'https://example.com/hook-b', remark: 'B', enabled: true },
      ],
    });
    let bCalls = 0;
    const sentUrls: string[] = [];
    sendFeishuWebhookMock.mockImplementation(async (config: { url: string }) => {
      sentUrls.push(config.url);
      if (config.url.endsWith('/hook-b')) {
        bCalls += 1;
        return bCalls === 1
          ? { ok: false, retryCount: 0, errorMessage: 'temporary failure' }
          : { ok: true, retryCount: 0 };
      }
      return { ok: true, retryCount: 0 };
    });

    const first = await pushDelivery.pushEventToFeishu(eventId, 'normal');
    expect(first).toMatchObject({ status: 'partial', attempted: 2, succeeded: 1, failed: 1 });
    expect(sentUrls.filter((url) => url.endsWith('/hook-a'))).toHaveLength(1);
    expect(sentUrls.filter((url) => url.endsWith('/hook-b'))).toHaveLength(1);
    const afterFirst = await db.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(afterFirst.pushedAt).toBeNull();
    expect(afterFirst.nextPushRetryAt).not.toBeNull();
    await db.event.update({ where: { id: eventId }, data: { nextPushRetryAt: new Date(Date.now() - 1_000) } });

    const settings = await pushPolicy.readPushSettings();
    expect(await pushPolicy.hasDuePushableEvent(settings, true)).toBe(true);
    expect(await pushPolicy.countPushableEvents(settings, true)).toBe(1);
    expect((await pushPolicy.findPushableEventBatch(settings, true)).map((row) => row.id)).toEqual([eventId]);

    const retry = await pushDelivery.pushEventToFeishu(eventId, 'retry_failed');
    expect(retry.status).toBe('completed');
    expect(sentUrls.filter((url) => url.endsWith('/hook-a'))).toHaveLength(1);
    expect(sentUrls.filter((url) => url.endsWith('/hook-b'))).toHaveLength(2);
    const finalEvent = await db.event.findUniqueOrThrow({ where: { id: eventId } });
    expect(finalEvent.pushedAt).not.toBeNull();
    const deliveries = await db.pushDelivery.findMany({ where: { eventId } });
    const succeededA = deliveries.filter((item) => item.status === 'succeeded' && item.mode === 'normal');
    expect(succeededA).toHaveLength(1);
  });
});
