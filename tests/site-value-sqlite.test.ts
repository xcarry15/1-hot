import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/db');

const projectRoot = path.resolve(__dirname, '..');
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'hot-site-value-'));
const databaseUrl = `file:${path.join(temporaryDirectory, 'site-value.db')}`;
let db: PrismaClient;
let pushPolicy: typeof import('@/lib/push/policy');
let settingsService: typeof import('@/lib/settings-service');
let siteService: typeof import('@/lib/site-selection/service');
let buildSiteValueUpdateFromArticle: typeof import('@/lib/site-selection/persist').buildSiteValueUpdateFromArticle;

beforeAll(async () => {
  writeFileSync(path.join(temporaryDirectory, 'site-value.db'), '');
  execFileSync(process.execPath, [path.join(projectRoot, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: projectRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    timeout: 60_000,
  });
  vi.stubEnv('DATABASE_URL', databaseUrl);
  ({ db } = await import('@/lib/db'));
  pushPolicy = await import('@/lib/push/policy');
  settingsService = await import('@/lib/settings-service');
  siteService = await import('@/lib/site-selection/service');
  ({ buildSiteValueUpdateFromArticle } = await import('@/lib/site-selection/persist'));
}, 90_000);

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.pushLog.deleteMany();
  await db.pushDelivery.deleteMany();
  await db.pushTarget.deleteMany();
  await db.event.updateMany({ data: { representativeArticleId: null, mergedIntoId: null } });
  await db.article.deleteMany();
  await db.event.deleteMany();
  await db.source.deleteMany();
  await db.setting.deleteMany();
});

async function createArticleAndEvent(
  id: string,
  options: {
    siteValueRecommend?: boolean;
    siteValueAutoRecommend?: boolean;
    score?: number;
    relevance?: number;
    publicStatus?: string;
    publicPublishedAt?: Date;
    createdAt?: Date;
    pushedAt?: Date | null;
    clusterReviewStatus?: string;
    pushBlockedReason?: string;
    isAd?: boolean;
    aiStatus?: string;
    clusterStatus?: string;
    aiConfidence?: number | null;
    sourceDeleted?: boolean;
    publicEnabled?: boolean;
    withSucceededDelivery?: boolean;
    siteValueVersion?: string;
    omitStoredAssessment?: boolean;
    publicDateKey?: string;
    pushRetryCount?: number;
    nextPushRetryAt?: Date | null;
  } = {},
) {
  const sourceId = `s-${id}`;
  const now = new Date();
  const event = await db.source.create({
    data: { id: sourceId, name: `源-${id}`, url: `https://example.com/${id}`, publicEnabled: options.publicEnabled ?? true, deletedAt: options.sourceDeleted ? now : null },
  });
  if (event) {
    const articleData = {
      title: `测试品牌在杭州正式开业${id}`,
      cleanContent: '测试品牌在杭州万象城正式开业，上线小程序。',
      brand: '["测试品牌"]',
      eventSubjects: '["测试品牌"]',
      eventAction: '正式开店',
      eventObject: '杭州新店',
      aiStatus: options.aiStatus ?? 'done',
      clusterStatus: options.clusterStatus ?? 'clustered',
      fetchStatus: 'fetched' as const,
      score: options.score ?? 72,
      relevance: options.relevance ?? 80,
      isAd: options.isAd ?? false,
      aiConfidence: options.aiConfidence === undefined ? 88 : options.aiConfidence,
      publicStatus: options.publicStatus ?? 'published',
      publicPublishedAt: options.publicPublishedAt ?? now,
    };
    const siteFields = buildSiteValueUpdateFromArticle({
      title: articleData.title,
      cleanContent: articleData.cleanContent,
      brand: articleData.brand,
      eventSubjects: articleData.eventSubjects,
      eventAction: articleData.eventAction,
      eventObject: articleData.eventObject,
      aiConfidence: articleData.aiConfidence,
      relevance: articleData.relevance,
      isAd: articleData.isAd,
      adProbability: 5,
      summary: '测试品牌杭州新店开业。',
      keyPoints: '["杭州新店开业"]',
    });
    if (options.siteValueRecommend !== undefined || options.siteValueAutoRecommend !== undefined) {
      const parsed = JSON.parse(siteFields.siteValueAssessment) as { recommend: boolean; autoRecommend: boolean };
      if (options.siteValueRecommend !== undefined) parsed.recommend = options.siteValueRecommend;
      if (options.siteValueAutoRecommend !== undefined) parsed.autoRecommend = options.siteValueAutoRecommend;
      else if (options.siteValueRecommend === false) parsed.autoRecommend = false;
      siteFields.siteValueAssessment = JSON.stringify(parsed);
      siteFields.siteValueRecommend = parsed.recommend;
      siteFields.siteValueAutoRecommend = parsed.autoRecommend;
    }
    if (options.omitStoredAssessment) {
      siteFields.siteValueAssessment = '';
      siteFields.siteValueVersion = '';
      siteFields.siteValueRecommend = false;
      siteFields.siteValueAutoRecommend = false;
    }
    await db.article.create({
      data: {
        id: `a-${id}`,
        sourceId,
        url: `https://example.com/a/${id}`,
        ...articleData,
        ...siteFields,
        siteValueVersion: options.siteValueVersion ?? siteFields.siteValueVersion,
      },
    });
  }
  await db.event.create({
    data: {
      id: `e-${id}`,
      status: 'active',
      clusterReviewStatus: options.clusterReviewStatus ?? 'confirmed',
      publicStatus: options.publicStatus ?? 'published',
      publicPublishedAt: options.publicPublishedAt ?? now,
      publicDateKey: options.publicDateKey ?? '2026-12-30',
      firstSeenAt: options.createdAt ?? now,
      lastSeenAt: options.createdAt ?? now,
      createdAt: options.createdAt ?? now,
      pushedAt: options.pushedAt ?? null,
      pushBlockedReason: options.pushBlockedReason ?? '',
      pushRetryCount: options.pushRetryCount ?? 0,
      nextPushRetryAt: options.nextPushRetryAt ?? null,
    },
  });
  await db.event.update({ where: { id: `e-${id}` }, data: { representativeArticleId: `a-${id}`, articleCount: 1 } });
  if (options.withSucceededDelivery) {
    if ((await db.pushTarget.count()) === 0) {
      await db.pushTarget.create({ data: { id: 't1', name: '目标', urlHash: 'hash-t1' } });
    }
    await db.pushDelivery.create({
      data: { id: `d-${id}`, eventId: `e-${id}`, targetId: 't1', mode: 'normal', status: 'succeeded', sentAt: now, contentVersion: 'v1' },
    });
  }
  await db.event.update({ where: { id: `e-${id}` }, data: { representativeArticleId: `a-${id}` } });
  return { eventId: `e-${id}`, articleId: `a-${id}` };
}

async function ensureTarget(id = 't1') {
  return db.pushTarget.upsert({
    where: { urlHash: `hash-${id}` },
    update: {},
    create: { id, name: `目标-${id}`, urlHash: `hash-${id}` },
  });
}

async function createDelivery(input: {
  eventId: string;
  articleId?: string;
  targetId?: string;
  mode?: string;
  status: string;
  sentAt?: Date | null;
  createdAt?: Date;
  contentVersion?: string;
}) {
  await ensureTarget(input.targetId ?? 't1');
  return db.pushDelivery.create({
    data: {
      eventId: input.eventId,
      targetId: input.targetId ?? 't1',
      representativeArticleId: input.articleId,
      mode: input.mode ?? 'normal',
      status: input.status,
      sentAt: input.sentAt ?? null,
      createdAt: input.createdAt ?? new Date(),
      contentVersion: input.contentVersion ?? 'v1',
    },
  });
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

describe('选址价值 SQLite 集成', () => {
  it('代表文章宽松推荐与严格自动规则同步到 Event 物化列，代表清空后同步', async () => {
    const { eventId, articleId } = await createArticleAndEvent('sync', {
      siteValueRecommend: true,
      siteValueAutoRecommend: true,
    });
    await expect(db.event.findUniqueOrThrow({ where: { id: eventId }, select: { siteValueRecommend: true, siteValueAutoRecommend: true } }))
      .resolves.toEqual({ siteValueRecommend: true, siteValueAutoRecommend: true });
    await db.article.update({ where: { id: articleId }, data: { siteValueRecommend: false, siteValueAutoRecommend: false } });
    await expect(db.event.findUniqueOrThrow({ where: { id: eventId }, select: { siteValueRecommend: true, siteValueAutoRecommend: true } }))
      .resolves.toEqual({ siteValueRecommend: false, siteValueAutoRecommend: false });
    await db.article.update({ where: { id: articleId }, data: { siteValueRecommend: true, siteValueAutoRecommend: true } });
    await db.event.update({ where: { id: eventId }, data: { representativeArticleId: null } });
    await expect(db.event.findUniqueOrThrow({ where: { id: eventId }, select: { siteValueRecommend: true, siteValueAutoRecommend: true } }))
      .resolves.toEqual({ siteValueRecommend: false, siteValueAutoRecommend: false });
  });

  it('显式启用写入时间水位，关闭恢复，再启用重新计时；配置接口不能直接写水位', async () => {
    const rejected = await settingsService.updateSettings({
      site_value_auto_push_enabled: 'true',
      site_value_activated_at: '1',
    });
    expect(rejected.ok).toBe(false);
    expect((await pushPolicy.readPushSettings()).siteValueAutoPushEnabled).toBe(false);
    await settingsService.updateSettings({ site_value_auto_push_enabled: 'true' });
    let settings = await pushPolicy.readPushSettings();
    expect(settings.siteValueAutoPushEnabled).toBe(true);
    expect(settings.siteValueActivatedAt).toBeGreaterThan(0);
    expect(settings.siteValueActivatedAt).toBeGreaterThan(0);
    await db.setting.update({ where: { key: 'site_value_activated_at' }, data: { value: '1000' } });
    await settingsService.updateSettings({ site_value_auto_push_enabled: 'true' });
    settings = await pushPolicy.readPushSettings();
    expect(settings.siteValueActivatedAt).toBe(1000);
    await settingsService.updateSettings({ site_value_auto_push_enabled: 'false' });
    settings = await pushPolicy.readPushSettings();
    expect(settings.siteValueAutoPushEnabled).toBe(false);
    expect(settings.siteValueActivatedAt).toBeNull();
    await settingsService.updateSettings({ site_value_auto_push_enabled: 'true' });
    settings = await pushPolicy.readPushSettings();
    expect(settings.siteValueActivatedAt).toBeGreaterThanOrEqual(1000);
  });

  it('默认影子模式不改变旧队列；显式启用仅纳入水位后的新推荐事件并保留全部安全门禁', async () => {
    const cutoff = new Date('2026-12-30T00:00:00.000Z');
    await createArticleAndEvent('generic', { score: 80, relevance: 80, siteValueRecommend: false, createdAt: new Date('2026-12-30T01:00:00Z'), publicPublishedAt: new Date('2026-12-30T01:00:00Z') });
    await createArticleAndEvent('site-new', { score: 72, relevance: 80, siteValueRecommend: true, siteValueAutoRecommend: true, createdAt: new Date('2026-12-30T02:00:00Z'), publicPublishedAt: new Date('2026-12-30T02:00:00Z') });
    await createArticleAndEvent('site-loose-only', { score: 72, relevance: 80, siteValueRecommend: true, siteValueAutoRecommend: false, createdAt: new Date('2026-12-30T02:00:00Z'), publicPublishedAt: new Date('2026-12-30T02:00:00Z') });
    await createArticleAndEvent('site-old', { siteValueRecommend: true, createdAt: new Date('2026-12-29T02:00:00Z'), publicPublishedAt: new Date('2026-12-29T02:00:00Z') });
    await createArticleAndEvent('site-pushed', { withSucceededDelivery: true, pushedAt: new Date('2026-12-30T03:10:00Z'), createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-blocked', { pushBlockedReason: 'manual', createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-unreviewed', { clusterReviewStatus: 'pending', createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-ad', { isAd: true, createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-deleted-source', { sourceDeleted: true, createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-source-disabled', { publicEnabled: false, createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-revoked', { publicStatus: 'revoked', createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-low-relevance', { relevance: 65, createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });
    await createArticleAndEvent('site-low-confidence', { aiConfidence: 60, createdAt: new Date('2026-12-30T03:00:00Z'), publicPublishedAt: new Date('2026-12-30T03:00:00Z') });

    await db.setting.createMany({
      data: [
        { key: 'push_mode', value: 'realtime' },
        { key: 'push_min_score', value: '75' },
        { key: 'push_min_relevance', value: '70' },
        { key: 'site_value_auto_push_enabled', value: 'false' },
        { key: 'site_value_activated_at', value: '' },
      ],
    });
    const shadow = await pushPolicy.readPushSettings();
    expect(shadow.siteValueAutoPushEnabled).toBe(false);
    expect(await pushPolicy.countPushableEvents(shadow)).toBe(1);
    expect((await pushPolicy.findPushableEventBatch(shadow)).map((row) => row.id)).toEqual(['e-generic']);
    expect(await pushPolicy.hasDuePushableEvent(shadow)).toBe(true);

    await db.setting.update({ where: { key: 'site_value_auto_push_enabled' }, data: { value: 'true' } });
    await db.setting.update({ where: { key: 'site_value_activated_at' }, data: { value: String(cutoff.getTime()) } });
    const active = await pushPolicy.readPushSettings();
    expect(await pushPolicy.countPushableEvents(active)).toBe(2);
    const batch = await pushPolicy.findPushableEventBatch(active);
    expect(new Set(batch.map((row) => row.id))).toEqual(new Set(['e-generic', 'e-site-new']));
    expect(batch).toHaveLength(2);
    const looseCandidates = await siteService.loadSiteValueCandidates({ days: 7, limit: 100 });
    const looseOnly = looseCandidates.items.find((item) => item.eventId === 'e-site-loose-only');
    expect(looseOnly).toMatchObject({
      siteRecommend: true,
      autoRecommend: false,
      autoEligible: false,
    });

    // 通用门槛提高后旧分支为空，仍能由新分支探测到候选（验证 UNION/分支安全）。
    await db.setting.update({ where: { key: 'push_min_score' }, data: { value: '99' } });
    const highThreshold = await pushPolicy.readPushSettings();
    expect(await pushPolicy.countPushableEvents(highThreshold)).toBe(1);
    expect(await pushPolicy.hasDuePushableEvent(highThreshold)).toBe(true);
    expect((await pushPolicy.findPushableEventBatch(highThreshold)).map((row) => row.id)).toEqual(['e-site-new']);

    await db.setting.update({ where: { key: 'site_value_auto_push_enabled' }, data: { value: 'false' } });
    const restored = await pushPolicy.readPushSettings();
    expect(await pushPolicy.countPushableEvents(restored)).toBe(0);
    expect(await pushPolicy.hasDuePushableEvent(restored)).toBe(false);
  });

  it('有界候选队列只返回近期公开未推送且选址推荐的 Event，并可按需回测', async () => {
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    const now = new Date();
    await createArticleAndEvent('cand', { score: 72, relevance: 80, publicPublishedAt: now });
    await db.event.update({ where: { id: 'e-cand' }, data: { publicDateKey: todayKey } });
    const oldVersion = await createArticleAndEvent('old-version', { score: 72, relevance: 80, publicPublishedAt: now, siteValueVersion: 'site-value-v3' });
    await db.event.update({ where: { id: oldVersion.eventId }, data: { publicDateKey: todayKey } });
    const pushed = await createArticleAndEvent('pushed', { score: 72, relevance: 80, publicPublishedAt: now, withSucceededDelivery: true });
    await db.event.update({ where: { id: pushed.eventId }, data: { publicDateKey: todayKey, pushedAt: now } });
    const rejected = await createArticleAndEvent('rejected', { siteValueRecommend: false, publicPublishedAt: now });
    await db.article.update({
      where: { id: rejected.articleId },
      data: { title: '普通行业评论', cleanContent: '行业讨论，没有开门店的动作。', brand: '[]', eventSubjects: '[]', eventAction: '发布产品', eventObject: '观点' },
    });
    await db.event.update({ where: { id: rejected.eventId }, data: { publicDateKey: todayKey } });
    const candidates = await siteService.loadSiteValueCandidates({ days: 7, limit: 20 });
    expect(new Set(candidates.items.map((item) => item.eventId))).toEqual(new Set(['e-cand', oldVersion.eventId]));
    const current = candidates.items.find((item) => item.eventId === 'e-cand')!;
    expect(current).toMatchObject({
      siteRecommend: true,
      autoEligible: false,
      computedOnly: false,
      legacyPushEligible: false,
    });
    const historical = candidates.items.find((item) => item.eventId === oldVersion.eventId)!;
    expect(historical).toMatchObject({
      siteRecommend: true,
      autoEligible: false,
      computedOnly: true,
    });
    expect(candidates.scanTruncated).toBe(false);
    const yesterdayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(Date.now() - 86_400_000));
    const history = await createArticleAndEvent('history', { publicPublishedAt: new Date(Date.now() - 86_400_000) });
    await db.event.update({ where: { id: history.eventId }, data: { publicDateKey: yesterdayKey } });
    const backtest = await siteService.loadSiteValueBacktest({ days: 7 });
    expect(backtest.publicEvents).toBeGreaterThanOrEqual(1);
    expect(backtest.notes.length).toBeGreaterThan(0);
  });

  it('候选保留无存储评估的实时规则推荐并标记仅本次计算；排除部分成功/已发送，保留失败重试，新增优先并标明截断', async () => {
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    const cutoff = new Date(Date.now() - 60_000);
    await db.setting.createMany({
      data: [
        { key: 'push_min_score', value: '80' },
        { key: 'push_min_relevance', value: '71' },
        { key: 'site_value_auto_push_enabled', value: 'true' },
        { key: 'site_value_activated_at', value: String(cutoff.getTime()) },
      ],
    });
    const stored = await createArticleAndEvent('stored-current', {
      score: 72, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(), publicPublishedAt: new Date(),
    });
    const historical = await createArticleAndEvent('historical-no-store', {
      score: 72, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(), publicPublishedAt: new Date(), omitStoredAssessment: true,
    });
    const preCutoff = await createArticleAndEvent('stored-pre-cutoff', {
      score: 72, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(Date.now() - 300_000), publicPublishedAt: new Date(Date.now() - 300_000),
    });
    const generic = await createArticleAndEvent('generic-reached', {
      score: 85, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(), publicPublishedAt: new Date(),
    });
    const partial = await createArticleAndEvent('partial-success', {
      score: 72, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(), publicPublishedAt: new Date(),
    });
    const sent = await createArticleAndEvent('already-sent', {
      score: 72, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(), publicPublishedAt: new Date(), pushedAt: new Date(),
    });
    const legacyLog = await createArticleAndEvent('legacy-log-success', {
      score: 72, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(), publicPublishedAt: new Date(),
    });
    const retry = await createArticleAndEvent('failed-retry', {
      score: 72, relevance: 80, publicDateKey: todayKey,
      createdAt: new Date(), publicPublishedAt: new Date(),
      pushRetryCount: 1, nextPushRetryAt: new Date(Date.now() - 1_000),
    });
    await ensureTarget('t1');
    await ensureTarget('t2');
    await createDelivery({
      eventId: partial.eventId, articleId: partial.articleId, targetId: 't1',
      status: 'succeeded', sentAt: new Date(),
    });
    await createDelivery({
      eventId: partial.eventId, articleId: partial.articleId, targetId: 't2',
      status: 'failed', sentAt: null,
    });
    await db.pushLog.create({
      data: {
        eventId: legacyLog.eventId,
        representativeArticleId: legacyLog.articleId,
        status: 'success',
        mode: 'normal',
      },
    });
    await createDelivery({
      eventId: retry.eventId, articleId: retry.articleId, targetId: 't1',
      status: 'failed', sentAt: null,
    });

    const truncated = await siteService.loadSiteValueCandidates({ days: 7, limit: 4 });
    expect(truncated).toMatchObject({
      scanLimit: 500,
      displayLimit: 4,
      scanTruncated: false,
      displayTruncated: true,
      eligibleCandidates: 5,
    });
    expect(truncated.scannedEvents).toBe(5);
    const truncatedIds = truncated.items.map((item) => item.eventId);
    expect(truncatedIds).toHaveLength(4);
    expect(truncatedIds).not.toContain(generic.eventId);
    expect(truncatedIds).not.toContain(partial.eventId);
    expect(truncatedIds).not.toContain(sent.eventId);
    expect(truncatedIds).not.toContain(legacyLog.eventId);
    expect(new Set(truncatedIds)).toEqual(new Set([
      stored.eventId, historical.eventId, preCutoff.eventId, retry.eventId,
    ]));

    const historicalItem = truncated.items.find((item) => item.eventId === historical.eventId)!;
    expect(historicalItem).toMatchObject({
      siteRecommend: true,
      autoEligible: false,
      computedOnly: true,
    });
    const storedItem = truncated.items.find((item) => item.eventId === stored.eventId)!;
    expect(storedItem).toMatchObject({
      siteRecommend: true,
      autoEligible: true,
      computedOnly: false,
    });
    const preCutoffItem = truncated.items.find((item) => item.eventId === preCutoff.eventId)!;
    expect(preCutoffItem).toMatchObject({
      siteRecommend: true,
      autoEligible: false,
      computedOnly: false,
    });
    const retryItem = truncated.items.find((item) => item.eventId === retry.eventId)!;
    expect(retryItem.autoEligible).toBe(true);

    const full = await siteService.loadSiteValueCandidates({ days: 7, limit: 50 });
    expect(full).toMatchObject({ displayTruncated: false, eligibleCandidates: 5 });
    expect(full.items.map((item) => item.eventId).at(-1)).toBe(generic.eventId);
    expect(full.items.find((item) => item.eventId === generic.eventId)).toMatchObject({
      siteRecommend: true,
      autoEligible: true,
      legacyPushEligible: true,
    });
  });

  it('人工强推回测只计入北京完整日内成功发送且按事件去重，公开样本交集单独计算补回', async () => {
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    const endKey = shiftDateKey(todayKey, -1);
    const startKey = shiftDateKey(endKey, -6);
    const startMs = Date.parse(`${startKey}T00:00:00+08:00`);
    const endMs = Date.parse(`${shiftDateKey(endKey, 1)}T00:00:00+08:00`);
    const inside = new Date(startMs + 12 * 3_600_000);

    const createManualEvent = (id: string, options: Parameters<typeof createArticleAndEvent>[1] = {}) => (
      createArticleAndEvent(id, {
        score: 60,
        relevance: 80,
        publicDateKey: endKey,
        publicPublishedAt: inside,
        createdAt: inside,
        ...options,
      })
    );
    const publicDouble = await createManualEvent('manual-public-double');
    await ensureTarget('t1');
    await ensureTarget('t2');
    await createDelivery({
      eventId: publicDouble.eventId, articleId: publicDouble.articleId, targetId: 't1',
      mode: 'manual_force', status: 'succeeded', sentAt: inside,
    });
    await createDelivery({
      eventId: publicDouble.eventId, articleId: publicDouble.articleId, targetId: 't2',
      mode: 'manual_force', status: 'succeeded', sentAt: inside,
    });
    const outside = await createManualEvent('manual-outside-public', { publicStatus: 'revoked' });
    await createDelivery({
      eventId: outside.eventId, articleId: outside.articleId,
      mode: 'manual_force', status: 'succeeded', sentAt: inside,
    });
    const atStart = await createManualEvent('manual-start-boundary');
    await createDelivery({
      eventId: atStart.eventId, articleId: atStart.articleId,
      mode: 'manual_force', status: 'succeeded', sentAt: new Date(startMs),
    });
    const crossCreated = await createManualEvent('manual-created-outside', {
      createdAt: new Date(startMs - 86_400_000),
    });
    await createDelivery({
      eventId: crossCreated.eventId, articleId: crossCreated.articleId,
      mode: 'manual_force', status: 'succeeded', sentAt: inside,
      createdAt: new Date(startMs - 86_400_000),
    });
    const failed = await createManualEvent('manual-failed');
    await createDelivery({
      eventId: failed.eventId, articleId: failed.articleId,
      mode: 'manual_force', status: 'failed', sentAt: inside,
    });
    const pending = await createManualEvent('manual-pending');
    await createDelivery({
      eventId: pending.eventId, articleId: pending.articleId,
      mode: 'manual_force', status: 'pending', sentAt: null,
    });
    const noSent = await createManualEvent('manual-success-no-sent');
    await createDelivery({
      eventId: noSent.eventId, articleId: noSent.articleId,
      mode: 'manual_force', status: 'succeeded', sentAt: null,
    });
    const atEnd = await createManualEvent('manual-end-boundary');
    await createDelivery({
      eventId: atEnd.eventId, articleId: atEnd.articleId,
      mode: 'manual_force', status: 'succeeded', sentAt: new Date(endMs),
    });

    const backtest = await siteService.loadSiteValueBacktest({ days: 7 });
    expect(backtest.manualForceEvents).toBe(4);
    expect(backtest.manualForceInPublicEvents).toBe(3);
    expect(backtest.baseManualOverlap).toBe(0);
    expect(backtest.siteManualOverlap).toBe(3);
    expect(backtest.manualRecoveredBySite).toBe(3);
    expect(backtest.manualMissedByUnion).toBe(0);
    expect(backtest.notes.join('\n')).toContain('公开样本');
  });
});
