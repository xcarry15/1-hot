import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { db } from '@/lib/db';
import { listPublicArticles, publicEventWhere } from '@/lib/public-article-service';
import { getTechnicalWorkQueue, invalidateTechnicalWorkQueueCache } from '@/lib/technical-work-queue-service';
import * as settings from '@/lib/settings';
import { getPushTargetStatesForEvents } from '@/lib/push/delivery';
import { publicArticleListCache, invalidatePublicArticleCache } from '@/lib/public-article-cache';

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SCHEMA_PATH = path.join(PROJECT_ROOT, 'prisma', 'schema.prisma');
const MIGRATIONS_PATH = path.join(PROJECT_ROOT, 'prisma', 'migrations');
const TEST_TMP = mkdtempSync(path.join(tmpdir(), 'hot2-migrations-test-'));
const DB_PATH = path.join(TEST_TMP, 'clean.db');
const DATABASE_URL = `file:${DB_PATH.replace(/\\/g, '/')}`;
const INCREMENTAL_DB_PATH = path.join(TEST_TMP, 'incremental.db');
const INCREMENTAL_PRISMA_PATH = path.join(TEST_TMP, 'incremental-prisma');
const INCREMENTAL_SCHEMA_PATH = path.join(INCREMENTAL_PRISMA_PATH, 'schema.prisma');
const INCREMENTAL_MIGRATIONS_PATH = path.join(INCREMENTAL_PRISMA_PATH, 'migrations');
const INCREMENTAL_DATABASE_URL = `file:${INCREMENTAL_DB_PATH.replace(/\\/g, '/')}`;
const COMMAND_TIMEOUT_MS = 180_000;

function prismaEntry(): string {
  const entry = path.join(PROJECT_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
  if (!existsSync(entry)) throw new Error(`Prisma CLI 不存在：${entry}`);
  return entry;
}

function runPrisma(args: string[], databaseUrl = DATABASE_URL): string {
  return execFileSync(process.execPath, [prismaEntry(), ...args], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: COMMAND_TIMEOUT_MS,
    env: { ...process.env, DATABASE_URL: databaseUrl },
  });
}

afterAll(() => {
  rmSync(TEST_TMP, { recursive: true, force: true });
});

describe('Prisma migration smoke', () => {
  it('空 SQLite 可应用全部 migration，且最终结构与 schema 无漂移', () => {
    writeFileSync(DB_PATH, '');

    const deployOutput = runPrisma(['migrate', 'deploy']);
    expect(deployOutput).toMatch(/migrations have been successfully applied|No pending migrations/i);

    expect(() => runPrisma([
      'migrate', 'diff',
      '--from-url', DATABASE_URL,
      '--to-schema-datamodel', SCHEMA_PATH,
      '--exit-code',
    ])).not.toThrow();
  }, 240_000);

  it('公开列表与 Prisma 门禁及原修订指纹等价', async () => {
    const feedUrl = `file:${path.join(TEST_TMP, 'feed.db').replace(/\\/g, '/')}`;
    runPrisma(['migrate', 'deploy'], feedUrl);
    await verifyPublicFeed(feedUrl);
  }, 240_000);

  it('最新投递 SQL 处理并列时间、未知结果和未尝试的目标', async () => {
    const url = `file:${path.join(TEST_TMP, 'delivery.db').replace(/\\/g, '/')}`;
    runPrisma(['migrate', 'deploy'], url);
    const client = new PrismaClient({ datasourceUrl: url });
    const now = new Date('2026-12-01T01:02:03.123Z');
    try {
      await client.event.createMany({ data: ['1010', '1011', '1012'].map(id => ({
        id, firstSeenAt: now, lastSeenAt: now,
      })) });
      await verifyLatestDeliveries(client, now);
    } finally {
      await client.$disconnect();
    }
  }, 240_000);

  it('已有当前 migration 链前缀时，可增量应用后续 migration', () => {
    const migrationNames = readdirSync(MIGRATIONS_PATH, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const latestMigration = migrationNames.at(-1);
    if (!latestMigration) throw new Error('当前 migration 链为空');

    cpSync(SCHEMA_PATH, INCREMENTAL_SCHEMA_PATH);
    cpSync(MIGRATIONS_PATH, INCREMENTAL_MIGRATIONS_PATH, { recursive: true });
    rmSync(path.join(INCREMENTAL_MIGRATIONS_PATH, latestMigration), {
      recursive: true,
      force: true,
    });
    writeFileSync(INCREMENTAL_DB_PATH, '');

    const deployArgs = ['migrate', 'deploy', '--schema', INCREMENTAL_SCHEMA_PATH];
    expect(() => runPrisma(deployArgs, INCREMENTAL_DATABASE_URL)).not.toThrow();

    cpSync(
      path.join(MIGRATIONS_PATH, latestMigration),
      path.join(INCREMENTAL_MIGRATIONS_PATH, latestMigration),
      { recursive: true },
    );
    expect(() => runPrisma(deployArgs, INCREMENTAL_DATABASE_URL)).not.toThrow();
    expect(() => runPrisma([
      'migrate', 'diff',
      '--from-url', INCREMENTAL_DATABASE_URL,
      '--to-schema-datamodel', INCREMENTAL_SCHEMA_PATH,
      '--exit-code',
    ], INCREMENTAL_DATABASE_URL)).not.toThrow();
  }, 240_000);
});

// 用真实 SQLite 对照 Prisma 原始公开资格及修订投影，覆盖跨批次、同时间游标和搜索。
async function verifyPublicFeed(url: string) {
  const client = new PrismaClient({ datasourceUrl: url });
  const now = new Date('2026-12-01T01:02:03.123Z');
  const ids = Array.from({ length: 510 }, (_, i) => String(i + 1000));
  const transaction = vi.mocked(db.$transaction);
  transaction.mockImplementation(client.$transaction.bind(client));
  try {
    await client.source.createMany({ data: ['open', 'hidden', 'deleted'].map((id) => ({
      id, name: id, url: id, publicEnabled: id !== 'hidden', deletedAt: id === 'deleted' ? now : null,
    })) });
    await client.article.createMany({ data: ids.map((id, i) => ({
      id, url: id, title: i === 10 ? "A'店" : i < 8 ? '店' : '资讯', summary: i === 11 ? '店' : '',
      brand: i === 12 ? '店' : '', sourceId: i === 0 ? 'hidden' : i === 1 ? 'deleted' : 'open',
      aiStatus: i === 2 ? 'pending' : 'done', clusterStatus: i === 3 ? 'needs_review' : 'clustered',
      publicStatus: 'published', publicOverride: 'auto', publicContentUpdatedAt: i % 2 ? now : null,
    })) });
    await client.event.createMany({ data: ids.map((id, i) => ({
      id, firstSeenAt: now, lastSeenAt: now, publicSortAt: i < 8 ? new Date(+now + 1) : i < 491 || i === 509 ? new Date(+now - 1) : now,
      representativeArticleId: i === 4 ? null : id,
      publicStatus: i === 5 ? 'revoked' : 'published', status: i === 6 ? 'merged' : 'active',
      clusterReviewStatus: i === 7 ? 'pending' : 'confirmed',
    })) });
    const expected = await client.event.findMany({
      where: publicEventWhere, orderBy: { id: 'asc' },
      select: {
        id: true, articleCount: true, publicSortAt: true, representativeArticleId: true,
        representativeArticle: { select: { publicContentUpdatedAt: true, source: { select: { name: true, type: true } } } },
      },
    });
    const hash = createHash('sha256');
    for (const row of expected) hash.update(JSON.stringify(row) + '\n');
    const first = await listPublicArticles();
    expect(first.total).toBe(502);
    expect(first.revision).toBe(hash.digest('hex'));
    const second = await listPublicArticles({ cursor: first.nextCursor! });
    expect([...first.groups, ...second.groups].flatMap(group => group.items.map(item => item.id)))
      .toEqual([...ids.slice(491, 509).reverse(), ids[509], ...ids.slice(486, 491).reverse()]);
    for (const [search, total] of [['店', 3], ["a'店", 1], ["' OR 1=1 --", 0], ['%', 502]] as const) {
      const page = await listPublicArticles({ search });
      expect(page.total).toBe(total);
      expect(page.displayedArticleCount).toBe(Math.min(12, total));
    }

    // 刻意保留修订缓存，绕过列表缓存，验证跨事务写入也不会复用错误指纹。
    const reread = (search = '') => {
      publicArticleListCache.clear();
      return listPublicArticles({ search });
    };
    const version = () => client.publicFeedVersion.findUniqueOrThrow({ where: { id: 1 } });
    const original = await version();
    await client.event.update({ where: { id: '1010' }, data: { viewCount: { increment: 1 } } });
    expect(await version()).toEqual(original);
    await expect(client.$transaction(async tx => {
      await tx.event.update({ where: { id: '1010' }, data: { publicStatus: 'revoked' } });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(await version()).toEqual(original);
    await client.article.update({ where: { id: '1010' }, data: { title: '改名' } });
    expect((await reread('店')).total).toBe(2);
    expect((await reread()).revision).toBe(first.revision);
    await client.article.update({ where: { id: '1012' }, data: { publicContentUpdatedAt: now } });
    expect((await reread()).revision).not.toBe(first.revision);
    await client.event.update({ where: { id: '1010' }, data: { publicStatus: 'revoked' } });
    expect((await reread()).total).toBe(501);
    const revoked = await reread();
    await client.source.update({ where: { id: 'open' }, data: { name: '来源更名' } });
    const renamed = await reread();
    expect(renamed.revision).not.toBe(revoked.revision);
    await client.article.create({ data: { id: 'replacement', sourceId: 'open', title: '替换', url: 'replacement', aiStatus: 'done', clusterStatus: 'clustered', publicStatus: 'published', publicOverride: 'auto' } });
    await client.event.update({ where: { id: '1012' }, data: { representativeArticleId: 'replacement' } });
    expect((await reread()).revision).not.toBe(renamed.revision);
    await client.article.update({ where: { id: 'replacement' }, data: { clusterStatus: 'needs_review' } });
    expect((await reread()).total).toBe(500);
    await client.event.create({ data: {
      id: 'new', firstSeenAt: now, lastSeenAt: now, publicSortAt: now, representativeArticleId: '1012', publicStatus: 'published',
    } });
    expect((await reread()).total).toBe(501);
    await client.article.delete({ where: { id: '1012' } });
    expect((await reread()).total).toBe(500);
    const beforeDiscard = await version();
    await client.article.delete({ where: { id: '1004' } });
    expect(await version()).toEqual(beforeDiscard);
    await client.event.delete({ where: { id: '1011' } });
    expect((await reread()).total).toBe(499);
    await client.source.update({ where: { id: 'open' }, data: { publicEnabled: false } });
    expect((await reread()).total).toBe(0);
  } finally {
    invalidatePublicArticleCache();
    transaction.mockReset();
    await client.$disconnect();
  }
}

async function verifyLatestDeliveries(client: PrismaClient, now: Date) {
  const url = 'https://example.invalid/test';
  const urlHash = createHash('sha256').update(url).digest('hex').slice(0, 16);
  await client.pushTarget.create({ data: { id: 'target', name: 'target', urlHash } });
  await client.pushDelivery.createMany({ data: [
    { eventId: '1010', status: 'failed', createdAt: now, updatedAt: now },
    { eventId: '1010', status: 'succeeded', createdAt: new Date(+now + 1), updatedAt: now },
    { eventId: '1011', status: 'sending', createdAt: now, updatedAt: now },
    { eventId: '1011', status: 'succeeded', createdAt: now, updatedAt: new Date(+now - 1) },
  ].map((row, i) => ({ ...row, targetId: 'target', contentVersion: String(i) })) });
  const configs = vi.spyOn(settings, 'getWebhookConfigs').mockResolvedValue([{ url, enabled: true, remark: '' }]);
  const targets = vi.mocked(db.pushTarget.findMany).mockResolvedValue(await client.pushTarget.findMany());
  const raw = vi.mocked(db.$queryRaw).mockImplementation(client.$queryRaw.bind(client));
  try {
    const states = await getPushTargetStatesForEvents(['1010', '1011', '1012']);
    expect(states.get('1010')?.[0]).toMatchObject({ latestStatus: 'success', latestUpdatedAt: now });
    expect(states.get('1011')?.[0].latestStatus).toBe('unknown');
    expect(states.get('1012')?.[0].latestStatus).toBe('never_attempted');

    await client.source.createMany({ data: ['enabled', 'disabled', 'deleted'].map(id => ({
      id, name: id, url: id, enabled: id !== 'disabled', deletedAt: id === 'deleted' ? now : null,
    })) });
    const retryAt = new Date(Date.now() + 3_600_000);
    await client.article.createMany({ data: [
      { id: 'recovered' }, { id: 'unknown' },
      { id: 'multi', fetchStatus: 'failed' as const, clusterStatus: 'failed' },
      { id: 'skipped', aiStatus: 'skipped', skipReason: 'AI 连续失败 3 次' },
      { id: 'pending', aiStatus: 'pending', nextAiRetryAt: retryAt },
      { id: 'ignored', aiStatus: 'failed', technicalIgnoredAt: now },
      { id: 'disabled', aiStatus: 'failed', sourceId: 'disabled' },
      { id: 'deleted', aiStatus: 'failed', sourceId: 'deleted' },
    ].map(row => ({ sourceId: 'enabled', url: row.id, title: row.id, ...row })) });
    await client.event.update({ where: { id: '1010' }, data: { representativeArticleId: 'recovered' } });
    await client.event.update({ where: { id: '1011' }, data: { representativeArticleId: 'unknown' } });
    invalidateTechnicalWorkQueueCache();
    const queue = await getTechnicalWorkQueue();
    expect(queue.map(item => item.articleId).sort()).toEqual(['multi', 'pending', 'skipped', 'unknown']);
    expect(queue.find(item => item.articleId === 'multi')?.issues).toEqual(['process_failed', 'cluster_failed']);
    expect(queue.find(item => item.articleId === 'unknown')?.state).toBe('manual');
    expect(queue.find(item => item.articleId === 'pending')).toMatchObject({ state: 'waiting', retryAvailableAt: retryAt.toISOString() });
  } finally {
    invalidateTechnicalWorkQueueCache();
    raw.mockReset();
    targets.mockReset();
    configs.mockRestore();
  }
}
