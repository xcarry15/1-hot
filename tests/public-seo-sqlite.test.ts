import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Prisma, type PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/db');

const projectRoot = path.resolve(__dirname, '..');
const tempDir = mkdtempSync(path.join(tmpdir(), 'hot-seo-archive-'));
const databaseUrl = `file:${path.join(tempDir, 'seo.db')}`;
let db: PrismaClient;
let sitemap: typeof import('@/app/sitemap')['default'];
let getPublicArchivePage: typeof import('@/lib/public-archive-service').getPublicArchivePage;
let listPublicArchiveCategories: typeof import('@/lib/public-archive-service').listPublicArchiveCategories;
let listPublicSitemapArticles: typeof import('@/lib/public-archive-service').listPublicSitemapArticles;
let buildPublicArchivePageIdsSql: typeof import('@/lib/public-archive-service').buildPublicArchivePageIdsSql;
let buildPublicArchiveCategoriesSql: typeof import('@/lib/public-archive-service').buildPublicArchiveCategoriesSql;
let buildPublicSitemapQuery: typeof import('@/lib/public-archive-service').buildPublicSitemapQuery;
let buildPublicFeedIdsSql: typeof import('@/lib/public-article-service').buildPublicFeedIdsSql;
const baseTime = new Date('2026-11-01T00:00:00.000Z');
const SITE = 'https://seo.example.test';

function articleId(index: number): string {
  return `pub-a-${String(index).padStart(3, '0')}`;
}

function eventId(index: number): string {
  return `pub-e-${String(index).padStart(3, '0')}`;
}

async function seedPublicFixture() {
  const source = await db.source.create({
    data: { id: 's-open', name: '开放来源', url: 'https://open.example.test', publicEnabled: true, deletedAt: null },
  });
  const hiddenSource = await db.source.create({
    data: { id: 's-hidden', name: '关闭来源', url: 'https://hidden.example.test', publicEnabled: false, deletedAt: null },
  });
  const deletedSource = await db.source.create({
    data: { id: 's-deleted', name: '已删除来源', url: 'https://deleted.example.test', publicEnabled: true, deletedAt: baseTime },
  });
  expect([source.id, hiddenSource.id, deletedSource.id]).toEqual(['s-open', 's-hidden', 's-deleted']);

  const publicCount = 205;
  await db.article.createMany({
    data: Array.from({ length: publicCount }, (_, index) => {
      const category = index < 120 ? '餐饮' : index === 204 ? ' 零售 ' : '零售';
      const contentUpdated = index === 204 ? null : new Date(baseTime.getTime() - index * 60_000);
      return {
        id: articleId(index),
        sourceId: 's-open',
        url: `https://open.example.test/a/${index}`,
        title: `公开文章 ${index}`,
        summary: `公开摘要 ${index}`,
        brand: '["示例品牌"]',
        category,
        score: 80,
        aiStatus: 'done',
        clusterStatus: 'clustered',
        publicStatus: 'published',
        publicOverride: 'auto',
        publicContentUpdatedAt: contentUpdated,
        publishedAt: new Date(baseTime.getTime() - index * 60_000),
        createdAt: new Date(baseTime.getTime() - index * 60_000),
      };
    }),
  });
  await db.event.createMany({
    data: Array.from({ length: publicCount }, (_, index) => ({
      id: eventId(index),
      status: 'active',
      clusterReviewStatus: 'confirmed',
      publicStatus: 'published',
      representativeArticleId: articleId(index),
      articleCount: 1,
      firstSeenAt: new Date(baseTime.getTime() - index * 60_000),
      lastSeenAt: index === 204 ? new Date('2026-12-24T08:00:00.000Z') : new Date(baseTime.getTime() - index * 60_000),
      publicDateKey: '2026-11-01',
      publicSortAt: new Date(baseTime.getTime() - index * 1_000),
    })),
  });

  const invalidArticles = [
    { id: 'bad-hidden-source', sourceId: 's-hidden', overrides: {} },
    { id: 'bad-deleted-source', sourceId: 's-deleted', overrides: {} },
    { id: 'bad-ai-pending', sourceId: 's-open', overrides: { aiStatus: 'pending' } },
    { id: 'bad-cluster-review', sourceId: 's-open', overrides: { clusterStatus: 'needs_review' } },
    { id: 'bad-article-public-override', sourceId: 's-open', overrides: { publicOverride: 'hidden' } },
    { id: 'bad-article-unpublished', sourceId: 's-open', overrides: { publicStatus: 'unpublished' } },
    { id: 'bad-article-unknown-override', sourceId: 's-open', overrides: { publicOverride: 'draft' } },
    { id: 'bad-event-revoked', sourceId: 's-open', overrides: {} },
    { id: 'bad-event-merged', sourceId: 's-open', overrides: {} },
    { id: 'bad-event-review', sourceId: 's-open', overrides: {} },
    { id: 'bad-event-no-representative', sourceId: 's-open', overrides: {} },
  ] as const;
  await db.article.createMany({
    data: invalidArticles.map((entry, index) => ({
      id: entry.id,
      sourceId: entry.sourceId,
      url: `https://open.example.test/invalid/${index}`,
      title: `不可公开 ${index}`,
      summary: '不应出现',
      category: '餐饮',
      aiStatus: 'done',
      clusterStatus: 'clustered',
      publicStatus: 'published',
      publicOverride: 'auto',
      publicContentUpdatedAt: new Date('2026-12-20T00:00:00.000Z'),
      ...entry.overrides,
    })),
  });
  const invalidEvents = [
    { id: 'bad-event-revoked', rep: 'bad-event-revoked', overrides: { publicStatus: 'revoked' } },
    { id: 'bad-event-merged', rep: 'bad-event-merged', overrides: { status: 'merged' } },
    { id: 'bad-event-review', rep: 'bad-event-review', overrides: { clusterReviewStatus: 'pending' } },
    { id: 'bad-event-no-representative', rep: null, overrides: {} },
  ];
  await db.event.createMany({
    data: invalidEvents.map((entry, index) => ({
      id: entry.id,
      status: 'active',
      clusterReviewStatus: 'confirmed',
      publicStatus: 'published',
      representativeArticleId: entry.rep,
      articleCount: 1,
      firstSeenAt: baseTime,
      lastSeenAt: baseTime,
      publicSortAt: new Date(baseTime.getTime() + 10_000 + index),
      ...entry.overrides,
    })),
  });
}

beforeAll(async () => {
  writeFileSync(path.join(tempDir, 'seo.db'), '');
  execFileSync(process.execPath, [path.join(projectRoot, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: projectRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    timeout: 60_000,
  });
  vi.stubEnv('DATABASE_URL', databaseUrl);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE);
  ({ db } = await import('@/lib/db'));
  sitemap = (await import('@/app/sitemap')).default;
  ({
    getPublicArchivePage,
    listPublicArchiveCategories,
    listPublicSitemapArticles,
    buildPublicArchivePageIdsSql,
    buildPublicArchiveCategoriesSql,
    buildPublicSitemapQuery,
  } = await import('@/lib/public-archive-service'));
  ({ buildPublicFeedIdsSql } = await import('@/lib/public-article-service'));
  await seedPublicFixture();
}, 90_000);

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', databaseUrl);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE);
});

describe('公开资讯归档与动态 sitemap（真实 SQLite 门禁）', () => {
  it('归档分页和分类只包含当前公开内容，边界页/空页可判定', async () => {
    const first = await getPublicArchivePage({ page: 1 });
    expect(first.items).toHaveLength(12);
    expect(first.hasMore).toBe(true);
    expect(first.items.map((item) => item.id)).toEqual(Array.from({ length: 12 }, (_, index) => eventId(index)));
    expect(first.items[0]).toMatchObject({ title: '公开文章 0', category: '餐饮', sourceCount: 1 });

    const second = await getPublicArchivePage({ page: 2 });
    expect(second.items.map((item) => item.id)).toEqual(Array.from({ length: 12 }, (_, index) => eventId(index + 12)));
    expect(second.hasMore).toBe(true);

    const last = await getPublicArchivePage({ page: 18 });
    expect(last.items).toHaveLength(1);
    expect(last.items[0].id).toBe(eventId(204));
    expect(last.items[0].category).toBe('零售');
    expect(last.hasMore).toBe(false);

    const beyond = await getPublicArchivePage({ page: 19 });
    expect(beyond.items).toEqual([]);
    expect(beyond.hasMore).toBe(false);

    const categories = await listPublicArchiveCategories();
    expect(categories).toEqual([
      { name: '餐饮', count: 120 },
      { name: '零售', count: 85 },
    ]);

    const food = await getPublicArchivePage({ page: 1, category: '餐饮' });
    expect(food.items).toHaveLength(12);
    expect(food.items.every((item) => item.category === '餐饮')).toBe(true);
    expect(food.hasMore).toBe(true);
    const foodLast = await getPublicArchivePage({ page: 10, category: '餐饮' });
    expect(foodLast.items).toHaveLength(12);
    expect(foodLast.hasMore).toBe(false);
    const foodBeyond = await getPublicArchivePage({ page: 11, category: '餐饮' });
    expect(foodBeyond.items).toEqual([]);

    const retail = await getPublicArchivePage({ page: 2, category: '零售' });
    expect(retail.items.every((item) => item.category === '零售')).toBe(true);
    expect(retail.items[0].id).toBe(eventId(132));

    const invalid = await getPublicArchivePage({ page: 1, category: '不存在的分类' });
    expect(invalid.items).toEqual([]);
    const invalidIds = new Set(first.items.map((item) => item.id));
    expect(invalidIds.has('bad-hidden-source')).toBe(false);
    expect(invalidIds.has('bad-event-no-representative')).toBe(false);
  });

  it('sitemap 扫描支持游标分批与硬上限，查询计划使用公开事件索引', async () => {
    expect((await listPublicSitemapArticles({ limit: 5 })).map((item) => item.id)).toEqual(
      Array.from({ length: 5 }, (_, index) => eventId(index)),
    );
    const smallBatches = await listPublicSitemapArticles({ batchSize: 7 });
    expect(smallBatches).toHaveLength(205);
    expect(smallBatches[0].id).toBe(eventId(0));
    expect(smallBatches.at(-1)?.id).toBe(eventId(204));

    const explain = async (query: Prisma.Sql) => {
      const rows = await db.$queryRaw<Array<{ detail: string }>>(Prisma.sql`EXPLAIN QUERY PLAN ${query}`);
      return rows.map((row) => row.detail).join('\n');
    };
    const expectSearchEvents = (plan: string, allowGroupOrder = false) => {
      expect(plan).toContain('SEARCH e USING INDEX events_publicStatus_publicSortAt_idx');
      expect(plan).not.toMatch(/SCAN e\b/);
      if (!allowGroupOrder) expect(plan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
      expect(plan).not.toMatch(/SCAN (?:articles|sources|a|s)\b/);
    };
    const archivePlan = await explain(buildPublicArchivePageIdsSql({ offset: 12, limit: 13 }));
    expectSearchEvents(archivePlan);
    expect(archivePlan).toContain('SEARCH a USING INDEX');
    const archiveCategoryPlan = await explain(buildPublicArchivePageIdsSql({ category: '餐饮', offset: 12, limit: 13 }));
    expectSearchEvents(archiveCategoryPlan);
    const categoryPlan = await explain(buildPublicArchiveCategoriesSql());
    expectSearchEvents(categoryPlan, true);
    const feedPlan = await explain(buildPublicFeedIdsSql({ limit: 13 }));
    expectSearchEvents(feedPlan);
    const feedCursorPlan = await explain(buildPublicFeedIdsSql({
      limit: 13,
      cursor: { publicSortAt: new Date('2026-11-01T00:00:00.000Z'), id: eventId(10) },
    }));
    expectSearchEvents(feedCursorPlan);
    expect(feedCursorPlan).toContain('publicStatus=?');
    const sitemapPlan = await explain(buildPublicSitemapQuery({ limit: 200 }));
    expectSearchEvents(sitemapPlan);
    expect(sitemapPlan).toContain('SEARCH a USING INDEX');
    const sitemapCursorPlan = await explain(buildPublicSitemapQuery({
      limit: 200,
      cursor: { publicSortAt: new Date('2026-11-01T00:00:00.000Z'), id: eventId(10) },
    }));
    expectSearchEvents(sitemapCursorPlan);
  });

  it('sitemap 包含四类入口、全部分页/分类和真实 lastmod，排除非公开与隐藏内容', async () => {
    const articles = await listPublicSitemapArticles();
    expect(articles).toHaveLength(205);
    expect(articles.every((article) => article.id.startsWith('pub-e-'))).toBe(true);
    expect(articles.find((article) => article.id === eventId(204))?.lastModified)
      .toEqual(new Date('2026-12-24T08:00:00.000Z'));

    const entries = await sitemap();
    const urls = entries.map((entry) => entry.url);
    expect(urls).toContain(`${SITE}/`);
    expect(urls).toContain(`${SITE}/news`);
    expect(urls).toContain(`${SITE}/tools`);
    expect(urls).toContain(`${SITE}/about`);
    expect(urls).toContain(`${SITE}/news/${eventId(0)}`);
    expect(urls).toContain(`${SITE}/news/${eventId(204)}`);
    expect(urls).toContain(`${SITE}/news/page/2`);
    expect(urls).toContain(`${SITE}/news/page/18`);
    expect(urls).not.toContain(`${SITE}/news/page/19`);
    expect(urls).toContain(`${SITE}/news/category/${encodeURIComponent('餐饮')}`);
    expect(urls).toContain(`${SITE}/news/category/${encodeURIComponent('餐饮')}/page/10`);
    expect(urls).toContain(`${SITE}/news/category/${encodeURIComponent('零售')}/page/8`);
    expect(urls).not.toContain(`${SITE}/news/category/${encodeURIComponent('餐饮')}/page/11`);

    for (const hidden of [
      'bad-hidden-source', 'bad-deleted-source', 'bad-ai-pending', 'bad-cluster-review',
      'bad-article-public-override', 'bad-article-unpublished', 'bad-article-unknown-override',
      'bad-event-revoked', 'bad-event-merged', 'bad-event-review', 'bad-event-no-representative',
    ]) {
      expect(urls, `${hidden} 不应进入 sitemap`).not.toContain(`${SITE}/news/${hidden}`);
    }

    const byUrl = new Map(entries.map((entry) => [entry.url, entry]));
    expect(byUrl.get(`${SITE}/news/${eventId(0)}`)?.lastModified)
      .toEqual(new Date(baseTime.getTime()));
    expect(byUrl.get(`${SITE}/news/${eventId(204)}`)?.lastModified)
      .toEqual(new Date('2026-12-24T08:00:00.000Z'));
    expect(byUrl.get(`${SITE}/news`)?.lastModified).toEqual(new Date('2026-12-24T08:00:00.000Z'));
    expect(byUrl.get(`${SITE}/news/page/2`)?.lastModified)
      .toEqual(new Date(baseTime.getTime() - 12 * 60_000));
    expect(byUrl.get(`${SITE}/tools`)?.lastModified).toBeUndefined();
    expect(byUrl.get(`${SITE}/about`)?.lastModified).toBeUndefined();
  });

  it('公开状态变化或新增公开文章后，归档与 sitemap 在下一次读取即更新', async () => {
    await db.event.update({ where: { id: eventId(0) }, data: { publicStatus: 'revoked' } });
    await db.article.update({ where: { id: articleId(1) }, data: { publicOverride: 'hidden' } });

    const page = await getPublicArchivePage({ page: 1 });
    expect(page.items.map((item) => item.id)).not.toContain(eventId(0));
    expect(page.items.map((item) => item.id)).not.toContain(eventId(1));
    let urls = (await sitemap()).map((entry) => entry.url);
    expect(urls).not.toContain(`${SITE}/news/${eventId(0)}`);
    expect(urls).not.toContain(`${SITE}/news/${eventId(1)}`);

    await db.article.create({
      data: {
        id: 'new-public-article',
        sourceId: 's-open',
        url: 'https://open.example.test/a/new',
        title: '新增公开文章',
        summary: '新增摘要',
        category: '餐饮',
        aiStatus: 'done',
        clusterStatus: 'clustered',
        publicStatus: 'published',
        publicOverride: 'auto',
        publicContentUpdatedAt: new Date('2026-12-30T12:00:00.000Z'),
      },
    });
    await db.event.create({
      data: {
        id: 'new-public-event',
        status: 'active',
        clusterReviewStatus: 'confirmed',
        publicStatus: 'published',
        representativeArticleId: 'new-public-article',
        articleCount: 1,
        firstSeenAt: new Date('2026-12-30T12:00:00.000Z'),
        lastSeenAt: new Date('2026-12-30T12:00:00.000Z'),
        publicSortAt: new Date('2026-12-30T12:00:00.000Z'),
      },
    });
    urls = (await sitemap()).map((entry) => entry.url);
    expect(urls).toContain(`${SITE}/news/new-public-event`);
    const newPage = await getPublicArchivePage({ page: 1 });
    expect(newPage.items[0].id).toBe('new-public-event');
    const entries = await sitemap();
    expect(entries.find((entry) => entry.url === `${SITE}/news/new-public-event`)?.lastModified)
      .toEqual(new Date('2026-12-30T12:00:00.000Z'));

    // 恢复夹具，避免影响后续用例顺序。
    await db.event.update({ where: { id: eventId(0) }, data: { publicStatus: 'published' } });
    await db.article.update({ where: { id: articleId(1) }, data: { publicOverride: 'auto' } });
    await db.event.delete({ where: { id: 'new-public-event' } });
    await db.article.delete({ where: { id: 'new-public-article' } });
  });
});
