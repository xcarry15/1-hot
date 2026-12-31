import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Prisma, type PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/db');

const projectRoot = path.resolve(__dirname, '..');
const tempDir = mkdtempSync(path.join(tmpdir(), 'hot-public-visibility-'));
const databaseUrl = `file:${path.join(tempDir, 'visibility.db')}`;
const SITE = 'https://seo.example.test';
let db: PrismaClient;
let listPublicArticles: typeof import('@/lib/public-article-service').listPublicArticles;
let getPublicArticleDetail: typeof import('@/lib/public-article-service').getPublicArticleDetail;
let getPublicArchivePage: typeof import('@/lib/public-archive-service').getPublicArchivePage;
let listPublicArchiveCategories: typeof import('@/lib/public-archive-service').listPublicArchiveCategories;
let listPublicSitemapArticles: typeof import('@/lib/public-archive-service').listPublicSitemapArticles;
let getRelatedArticlesFor: typeof import('@/lib/article-related-service').getRelatedArticlesFor;
let buildPublicFeedIdsSql: typeof import('@/lib/public-article-service').buildPublicFeedIdsSql;
let sitemap: typeof import('@/app/sitemap')['default'];
const now = new Date();

async function createRepEvent(params: {
  key: string;
  title: string;
  category?: string;
  brand?: string;
  sourceId?: string;
  aiStatus?: string;
  clusterStatus?: string;
  publicStatus?: string;
  publicOverride?: string;
  eventStatus?: string;
  eventPublicStatus?: string;
  reviewStatus?: string;
  sortOffset?: number;
  pushedAt?: Date | null;
}) {
  const articleId = `a-${params.key}`;
  const eventId = `e-${params.key}`;
  await db.article.create({
    data: {
      id: articleId,
      sourceId: params.sourceId ?? 's-open',
      url: `https://open.example.test/${params.key}`,
      title: params.title,
      summary: `${params.title} 摘要`,
      brand: params.brand ?? '["品牌甲"]',
      category: params.category ?? '餐饮',
      score: 82,
      relevance: 85,
      aiStatus: params.aiStatus ?? 'done',
      clusterStatus: params.clusterStatus ?? 'clustered',
      publicStatus: params.publicStatus ?? 'published',
      publicOverride: params.publicOverride ?? 'auto',
      publicContentUpdatedAt: new Date(now.getTime() - (params.sortOffset ?? 0) * 1000),
      publishedAt: new Date(now.getTime() - (params.sortOffset ?? 0) * 1000),
      createdAt: new Date(now.getTime() - (params.sortOffset ?? 0) * 1000),
    },
  });
  await db.event.create({
    data: {
      id: eventId,
      status: params.eventStatus ?? 'active',
      clusterReviewStatus: params.reviewStatus ?? 'confirmed',
      publicStatus: params.eventPublicStatus ?? 'published',
      representativeArticleId: articleId,
      articleCount: 1,
      firstSeenAt: new Date(now.getTime() - (params.sortOffset ?? 0) * 1000),
      lastSeenAt: new Date(now.getTime() - (params.sortOffset ?? 0) * 1000),
      publicDateKey: '2026-12-30',
      publicSortAt: new Date(now.getTime() - (params.sortOffset ?? 0) * 1000),
      pushedAt: params.pushedAt ?? null,
      publicPublishedAt: new Date(now.getTime() - (params.sortOffset ?? 0) * 1000),
    },
  });
  await db.article.update({ where: { id: articleId }, data: { eventId } });
  return { articleId, eventId };
}

async function createMember(params: {
  id: string;
  eventId: string;
  title: string;
  brand?: string;
  sourceId?: string;
  aiStatus?: string;
  clusterStatus?: string;
  publicStatus?: string;
  publicOverride?: string;
  publicRevokedAt?: Date | null;
}) {
  await db.article.create({
    data: {
      id: params.id,
      eventId: params.eventId,
      sourceId: params.sourceId ?? 's-open',
      url: `https://open.example.test/${params.id}`,
      title: params.title,
      summary: `${params.title} 摘要`,
      brand: params.brand ?? '["品牌乙"]',
      category: '餐饮',
      score: 75,
      relevance: 80,
      aiStatus: params.aiStatus ?? 'done',
      clusterStatus: params.clusterStatus ?? 'clustered',
      publicStatus: params.publicStatus ?? 'unpublished',
      publicOverride: params.publicOverride ?? 'auto',
      publicRevokedAt: params.publicRevokedAt ?? null,
      publishedAt: new Date(now.getTime() - 60_000),
      createdAt: new Date(now.getTime() - 60_000),
    },
  });
}

beforeAll(async () => {
  writeFileSync(path.join(tempDir, 'visibility.db'), '');
  execFileSync(process.execPath, [path.join(projectRoot, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: projectRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    timeout: 60_000,
  });
  vi.stubEnv('DATABASE_URL', databaseUrl);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE);
  ({ db } = await import('@/lib/db'));
  ({ listPublicArticles, getPublicArticleDetail, buildPublicFeedIdsSql } = await import('@/lib/public-article-service'));
  ({ getPublicArchivePage, listPublicArchiveCategories, listPublicSitemapArticles } = await import('@/lib/public-archive-service'));
  ({ getRelatedArticlesFor } = await import('@/lib/article-related-service'));
  sitemap = (await import('@/app/sitemap')).default;

  await db.source.createMany({ data: [
    { id: 's-open', name: '开放来源', url: 'https://open.example.test', publicEnabled: true },
    { id: 's-hidden', name: '关闭来源', url: 'https://hidden.example.test', publicEnabled: false },
    { id: 's-deleted', name: '删除来源', url: 'https://deleted.example.test', publicEnabled: true, deletedAt: now },
  ] });

  const { eventId: publicEvent } = await createRepEvent({
    key: 'public', title: '公开代表文章', category: '餐饮', brand: '["品牌甲"]', sortOffset: 10,
  });
  await createMember({ id: 'm-same-public', eventId: publicEvent, title: '同事件公开报道', brand: '["品牌乙"]' });
  await createMember({ id: 'm-same-hidden-override', eventId: publicEvent, title: '同事件隐藏覆盖', publicOverride: 'hidden' });
  await createMember({ id: 'm-same-draft', eventId: publicEvent, title: '同事件草稿覆盖', publicOverride: 'draft' });
  await createMember({ id: 'm-same-revoked', eventId: publicEvent, title: '同事件已撤回', publicStatus: 'revoked', publicRevokedAt: now });
  await createMember({ id: 'm-same-hidden-source', eventId: publicEvent, title: '同事件隐藏来源', sourceId: 's-hidden' });
  await createMember({ id: 'm-same-ai-pending', eventId: publicEvent, title: '同事件未完成AI', aiStatus: 'pending' });

  await createRepEvent({
    key: 'brand-public', title: '同品牌公开文章', category: '零售', brand: '["品牌甲"]', sortOffset: 20,
  });
  await createRepEvent({
    key: 'brand-hidden-override', title: '同品牌隐藏覆盖', category: '零售', brand: '["品牌甲"]', publicOverride: 'hidden', sortOffset: 30,
  });
  await createRepEvent({
    key: 'brand-draft', title: '同品牌草稿覆盖', category: '零售', brand: '["品牌甲"]', publicOverride: 'draft', sortOffset: 40,
  });
  await createRepEvent({
    key: 'brand-article-unpublished', title: '同品牌代表未发布', category: '零售', brand: '["品牌甲"]', publicStatus: 'unpublished', sortOffset: 50,
  });
  await createRepEvent({
    key: 'brand-revoked', title: '同品牌事件已撤回', category: '零售', brand: '["品牌甲"]', eventPublicStatus: 'revoked', sortOffset: 60,
  });
  await createRepEvent({
    key: 'brand-pending-review', title: '同品牌待复核', category: '零售', brand: '["品牌甲"]', reviewStatus: 'pending', sortOffset: 70,
  });
  await createRepEvent({
    key: 'brand-hidden-source', title: '同品牌隐藏来源', category: '零售', brand: '["品牌甲"]', sourceId: 's-hidden', sortOffset: 80,
  });
  await createRepEvent({
    key: 'brand-event-unpublished', title: '同品牌事件未发布', category: '零售', brand: '["品牌甲"]', eventPublicStatus: 'unpublished', sortOffset: 90,
  });
  await createRepEvent({
    key: 'event-rep-hidden', title: '代表隐藏但成员公开', category: '餐饮', brand: '["品牌丙"]', publicOverride: 'hidden', sortOffset: 100,
  });
  await createMember({ id: 'm-under-hidden-event', eventId: 'e-event-rep-hidden', title: '隐藏事件下的公开成员', brand: '["品牌丙"]' });
  await createRepEvent({
    key: 'event-rep-unpublished', title: '代表未发布事件仍标记公开', category: '餐饮', brand: '["品牌丙"]', publicStatus: 'unpublished', sortOffset: 110,
  });
  await createMember({ id: 'm-under-unpublished-event', eventId: 'e-event-rep-unpublished', title: '未发布事件下的成员', brand: '["品牌丙"]' });
  await createRepEvent({
    key: 'public-invalid-category', title: '无效分类公开文章', category: '餐饮/饮品', brand: '["品牌丁"]', sortOffset: 120,
  });
  await createRepEvent({
    key: 'pushed-hidden', title: '推送可见隐藏文章', category: '餐饮', brand: '["品牌甲"]',
    publicOverride: 'hidden', publicStatus: 'unpublished', eventPublicStatus: 'unpublished', pushedAt: now, sortOffset: 130,
  });
}, 90_000);

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('公开站统一门禁（真实 SQLite）', () => {
  it('列表、归档、分类和 sitemap 排除隐藏/草稿/撤回/公私不一致并保留无效分类隔离', async () => {
    const expectedIds = ['e-public', 'e-brand-public', 'e-public-invalid-category'];
    const feed = await listPublicArticles();
    expect(feed.groups.flatMap((group) => group.items.map((item) => item.id)).sort()).toEqual([...expectedIds].sort());
    expect(feed.total).toBe(3);

    const archive = await getPublicArchivePage({ page: 1 });
    expect(archive.items.map((item) => item.id).sort()).toEqual([...expectedIds].sort());
    expect(archive.items.some((item) => item.title.includes('隐藏') || item.title.includes('草稿') || item.title.includes('撤回'))).toBe(false);

    const categories = await listPublicArchiveCategories();
    expect(categories).toHaveLength(2);
    expect(categories).toEqual(expect.arrayContaining([
      { name: '餐饮', count: 1 },
      { name: '零售', count: 1 },
    ]));
    const invalidCategoryPage = await getPublicArchivePage({ page: 1, category: '餐饮/饮品' });
    expect(invalidCategoryPage.items).toEqual([]);

    const sitemapArticles = await listPublicSitemapArticles();
    expect(sitemapArticles.map((item) => item.id).sort()).toEqual([...expectedIds].sort());
    const entries = await sitemap();
    const urls = entries.map((entry) => entry.url);
    for (const id of expectedIds) expect(urls).toContain(`${SITE}/news/${id}`);
    for (const id of [
      'e-brand-hidden-override', 'e-brand-draft', 'e-brand-article-unpublished', 'e-brand-revoked',
      'e-brand-pending-review', 'e-brand-hidden-source', 'e-brand-event-unpublished',
      'e-event-rep-hidden', 'e-event-rep-unpublished', 'e-pushed-hidden',
    ]) {
      expect(urls, `${id} 不应进入 sitemap`).not.toContain(`${SITE}/news/${id}`);
    }
    expect(urls).not.toContain(`${SITE}/news/category/${encodeURIComponent('餐饮/饮品')}`);
    expect(await getPublicArticleDetail('e-brand-hidden-override')).toBeNull();
    expect(await getPublicArticleDetail('e-brand-draft')).toBeNull();
    expect(await getPublicArticleDetail('e-brand-article-unpublished')).toBeNull();
    expect(await getPublicArticleDetail('e-brand-revoked')).toBeNull();
    expect(await getPublicArticleDetail('e-event-rep-hidden')).toBeNull();
    expect(await getPublicArticleDetail('e-pushed-hidden')).toBeNull();
  });

  it('详情相关文章保留同事件公开成员与同品牌公开事件，排除隐藏/草稿成员与隐藏事件', async () => {
    const detail = await getPublicArticleDetail('e-public');
    expect(detail?.id).toBe('e-public');
    const recent = detail?.recentArticles ?? [];
    expect(recent.map((item) => `${item.relation}:${item.id}`).sort()).toEqual([
      'same_brand:e-brand-public',
      'same_event:m-same-public',
    ].sort());
    const titles = recent.map((item) => item.title);
    expect(titles).toContain('同事件公开报道');
    expect(titles).toContain('同品牌公开文章');
    for (const hidden of [
      '同事件隐藏覆盖', '同事件草稿覆盖', '同事件已撤回', '同事件隐藏来源', '同事件未完成AI',
      '同品牌隐藏覆盖', '同品牌草稿覆盖', '同品牌代表未发布', '同品牌事件已撤回',
      '同品牌待复核', '同品牌隐藏来源', '同品牌事件未发布', '隐藏事件下的公开成员',
      '未发布事件下的成员', '推送可见隐藏文章',
    ]) {
      expect(titles).not.toContain(hidden);
    }

    const hiddenEventRelated = await getRelatedArticlesFor(
      { id: 'a-event-rep-hidden', brand: '["品牌丙"]', eventId: 'e-event-rep-hidden' },
      undefined,
      { visibility: 'public' },
    );
    expect(hiddenEventRelated).toEqual([]);
  });

  it('同日翻页与游标查询使用索引且不泄露隐藏文章', async () => {
    const detail = await getPublicArticleDetail('e-public');
    expect(detail?.navigation.next?.id).toBe('e-brand-public');
    const middle = await getPublicArticleDetail('e-brand-public');
    expect(middle?.navigation.previous?.id).toBe('e-public');
    expect(middle?.navigation.next?.id).toBe('e-public-invalid-category');
    const navigationIds = [detail?.navigation.previous?.id, detail?.navigation.next?.id, middle?.navigation.next?.id];
    expect(navigationIds).not.toContain('e-brand-hidden-override');
    expect(navigationIds).not.toContain('e-pushed-hidden');

    const explain = async (query: Prisma.Sql) => {
      const rows = await db.$queryRaw<Array<{ detail: string }>>(Prisma.sql`EXPLAIN QUERY PLAN ${query}`);
      return rows.map((row) => row.detail).join('\n');
    };
    const feedPlan = await explain(buildPublicFeedIdsSql({
      limit: 13,
      cursor: { publicSortAt: now, id: 'e-public' },
    }));
    expect(feedPlan).toContain('SEARCH e USING INDEX events_publicStatus_publicSortAt_idx');
    expect(feedPlan).not.toMatch(/SCAN e\b/);

    const sameDateSql = Prisma.sql`
      SELECT e.id, e.firstSeenAt, e.publicSortAt, e.representativeArticleId
      FROM events e
      LEFT JOIN articles AS a ON a.id = e.representativeArticleId
      LEFT JOIN sources AS s ON s.id = a.sourceId
      WHERE e.status = 'active' AND e.clusterReviewStatus = 'confirmed'
        AND e.publicStatus = 'published' AND e.representativeArticleId IS NOT NULL
        AND (a.aiStatus = 'done' AND a.clusterStatus = 'clustered'
          AND a.publicStatus = 'published' AND a.publicOverride IN ('auto', 'public')
          AND (s.publicEnabled = 1 AND s.deletedAt IS NULL AND s.id IS NOT NULL)
          AND a.id IS NOT NULL)
        AND e.publicDateKey = '2026-12-30'
      ORDER BY e.publicSortAt DESC, e.id DESC LIMIT 13 OFFSET 0
    `;
    const sameDatePlan = await explain(sameDateSql);
    expect(sameDatePlan).toContain('SEARCH e USING INDEX events_status_publicStatus_publicDateKey_publicSortAt_idx');
    expect(sameDatePlan).not.toMatch(/SCAN e\b/);
    expect(sameDatePlan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
  });

  it('推送分支与管理侧仍可读取隐藏内容，不受公开门禁影响', async () => {
    const pushedRelated = await getRelatedArticlesFor(
      { id: 'a-public', brand: '["品牌甲"]', eventId: 'e-public' },
      undefined,
      { visibility: 'pushed' },
    );
    expect(pushedRelated?.map((item) => item.eventId)).toContain('e-pushed-hidden');

    const hiddenArticle = await db.article.findUnique({ where: { id: 'a-brand-hidden-override' } });
    expect(hiddenArticle).toMatchObject({ publicOverride: 'hidden', title: '同品牌隐藏覆盖' });
    const draftEvent = await db.event.findUnique({ where: { id: 'e-brand-draft' } });
    expect(draftEvent?.representativeArticleId).toBe('a-brand-draft');
  });
});
