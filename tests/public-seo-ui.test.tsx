// @vitest-environment happy-dom

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicArticleListItemDto } from '@/contracts/public-articles';

const navigationMocks = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_NOT_FOUND' });
  }),
  permanentRedirect: vi.fn((url: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};308;` });
  }),
  redirect: vi.fn((url: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  }),
}));

const loaderMocks = vi.hoisted(() => ({
  loadPublicNewsArchive: vi.fn(),
}));
const articleMocks = vi.hoisted(() => ({
  getPublicArticleDetail: vi.fn(),
}));
const toolMocks = vi.hoisted(() => ({
  getPublicToolCategories: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/news',
  notFound: navigationMocks.notFound,
  permanentRedirect: navigationMocks.permanentRedirect,
  redirect: navigationMocks.redirect,
}));
vi.mock('@/lib/public-archive-loader', () => ({
  loadPublicNewsArchive: loaderMocks.loadPublicNewsArchive,
}));
vi.mock('@/lib/public-article-service', () => ({
  getPublicArticleDetail: articleMocks.getPublicArticleDetail,
}));
vi.mock('@/lib/tool-directory-service', () => ({
  getPublicToolCategories: toolMocks.getPublicToolCategories,
}));

import PublicNewsArchivePage, { metadata as newsMetadata } from '@/app/news/page';
import PublicNewsArchivePaginatedPage, { generateMetadata as generatePaginatedMetadata } from '@/app/news/page/[page]/page';
import PublicNewsCategoryPage, { generateMetadata as generateCategoryMetadata } from '@/app/news/category/[category]/page';
import PublicNewsCategoryPaginatedPage from '@/app/news/category/[category]/page/[page]/page';
import PublicNewsDetailPage, { generateMetadata as generateArticleMetadata } from '@/app/news/[id]/page';
import PublicNewsArchive from '@/components/public-news-archive';
import PublicArticleExpansion from '@/components/public-article-expansion';
import PublicHeader from '@/components/public-header';
import PublicFooter from '@/components/public-footer';
import PublicArticleFeed from '@/components/public-article-feed';
import PublicToolsPage from '@/components/public-tools/public-tools-page';
import type { PublicArchivePageData } from '@/lib/public-archive-service';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function render(element: ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(element);
  });
  return container;
}

function listItem(id: string, category = '餐饮'): PublicArticleListItemDto {
  return {
    id,
    title: `文章 ${id}`,
    originalSource: null,
    excerpt: '摘要',
    brand: '示例品牌',
    category,
    score: 80,
    publishedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    sourceCount: 1,
    source: { id: 's1', name: '示例来源', type: 'html' },
  };
}

function archiveData(overrides: Partial<PublicArchivePageData> = {}): PublicArchivePageData {
  return { page: 1, category: null, items: [listItem('e1')], hasMore: false, ...overrides };
}

const categories = [{ name: '餐饮', count: 3 }, { name: '零售', count: 2 }];

const articleDetail = {
  id: 'event-seo-test',
  title: '示例品牌新开门店',
  originalSource: null,
  excerpt: '摘要',
  brand: '示例品牌',
  category: '餐饮',
  score: 82,
  publishedAt: '2026-12-01T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  sourceCount: 2,
  source: { id: 's1', name: '示例来源', type: 'html' },
  url: 'https://source.example.test/article',
  summary: '文章摘要',
  keyPoints: ['要点一'],
  recentArticles: [],
  navigation: { previous: null, next: null },
};

describe('公开 SEO 归档、入口与文章回链', () => {
  it('/news 归档渲染真实分类导航、分页链接和空状态入口', async () => {
    const container = await render(
      <PublicNewsArchive
        page={2}
        category={null}
        items={[listItem('e2')]}
        hasMore
        categories={categories}
      />,
    );
    expect(container.querySelector('main a[href="/tools"]')).toBeNull();
    expect(container.querySelector('main a[href="/"]')).toBeNull();
    expect(container.querySelector('a[href="/news/category/%E9%A4%90%E9%A5%AE"]')).not.toBeNull();
    expect(container.querySelector('a[href="/news/category/%E9%9B%B6%E5%94%AE"]')).not.toBeNull();
    expect(container.querySelector('a[rel="prev"]')?.getAttribute('href')).toBe('/news');
    expect(container.querySelector('a[rel="next"]')?.getAttribute('href')).toBe('/news/page/3');
    expect(container.querySelector('a[href="/news/e2"]')).not.toBeNull();
  });

  it('归档第 500 页不再生成下一页链接，非法分类名不生成链接', async () => {
    const container = await render(
      <PublicNewsArchive
        page={500}
        category={null}
        items={[listItem('e500')]}
        hasMore
        categories={[{ name: '餐饮', count: 2 }, { name: '餐饮/饮品', count: 1 }, { name: 'a?b', count: 1 }]}
      />,
    );
    expect(container.querySelector('a[rel="next"]')).toBeNull();
    expect(container.querySelector('a[href="/news/page/501"]')).toBeNull();
    expect(container.querySelector('a[href*="%2F"]')).toBeNull();
    expect(container.querySelector('a[href*="a%3Fb"]')).toBeNull();
    expect(container.querySelector('a[rel="prev"]')?.getAttribute('href')).toBe('/news/page/499');
  });

  it('首页、页头页脚、工具页都提供真实归档/分类/相关入口（工具页保留真实产品说明）', async () => {
    const emptyFeed = await render(
      <PublicArticleFeed
        initialData={{ total: 0, groups: [], displayedArticleCount: 0, displayedDateCount: 0, nextCursor: null, hasMore: false }}
        search=""
        hasFilter={false}
      />,
    );
    expect(emptyFeed.querySelector('a[href="/news"]')).not.toBeNull();
    expect(emptyFeed.textContent).toContain('按时间归档');
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = '';

    const header = await render(<PublicHeader active="articles" />);
    expect(header.querySelector('a[href="/news"]')).not.toBeNull();
    expect(header.textContent).toContain('归档');
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = '';

    const footer = await render(<PublicFooter />);
    expect(footer.querySelector('a[href="/news"]')).not.toBeNull();
    expect(footer.querySelector('a[href="/tools"]')).not.toBeNull();
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = '';

    const tools = await render(
      <PublicToolsPage
        categories={[
          {
            id: 'geo-location',
            label: '地理位置',
            tools: [{
              id: 't1', name: 'POI搜索', description: '获取 POI 点位数据。', href: 'https://poi.example.test',
              icon: 'map', status: 'active', tags: [], requiresPassword: false,
            }],
          },
        ]}
      />,
    );
    expect(tools.querySelector('main a[href="/news"]')).toBeNull();
    expect(tools.querySelector('main a[href="/"]')).toBeNull();
    expect(tools.querySelector('main a[href="/about"]')).toBeNull();
    expect(tools.querySelector('a[href="#public-tool-category-geo-location"]')).not.toBeNull();
    expect(tools.textContent).toContain('工具中心');
    expect(tools.textContent).toContain('POI');
    expect(tools.textContent).not.toContain('管理员');
    expect(tools.textContent).not.toContain('后台');
  });

  it('/news 页面与分页/分类路由的 canonical、越界和无效路由处理', async () => {
    expect(newsMetadata.alternates?.canonical).toBe('/news');
    expect(newsMetadata.robots).toEqual({ index: true, follow: true });

    loaderMocks.loadPublicNewsArchive.mockResolvedValue({ data: archiveData(), categories });
    const homeHtml = await render(await PublicNewsArchivePage());
    expect(homeHtml.querySelector('a[href="/news/e1"]')).not.toBeNull();

    loaderMocks.loadPublicNewsArchive.mockResolvedValue({
      data: archiveData({ page: 2, items: [listItem('e2')], hasMore: true }),
      categories,
    });
    const page2Metadata = await generatePaginatedMetadata({ params: Promise.resolve({ page: '2' }) });
    expect(page2Metadata.alternates?.canonical).toBe('/news/page/2');
    expect(page2Metadata.robots).toEqual({ index: true, follow: true });
    const page2Html = await render(await PublicNewsArchivePaginatedPage({ params: Promise.resolve({ page: '2' }) }));
    expect(page2Html.querySelector('a[rel="prev"]')?.getAttribute('href')).toBe('/news');

    const invalidMetadata = await generatePaginatedMetadata({ params: Promise.resolve({ page: 'abc' }) });
    expect(invalidMetadata.alternates).toBeUndefined();
    expect(invalidMetadata.robots).toEqual({ index: false, follow: true });
    await expect(PublicNewsArchivePaginatedPage({ params: Promise.resolve({ page: 'abc' }) })).rejects.toThrow('NEXT_NOT_FOUND');
    await expect(PublicNewsArchivePaginatedPage({ params: Promise.resolve({ page: '501' }) })).rejects.toThrow('NEXT_NOT_FOUND');
    await expect(PublicNewsArchivePaginatedPage({ params: Promise.resolve({ page: '1' }) })).rejects.toMatchObject({ digest: 'NEXT_REDIRECT;replace;/news;308;' });

    loaderMocks.loadPublicNewsArchive.mockResolvedValue({ data: archiveData({ page: 19, items: [] }), categories });
    await expect(PublicNewsArchivePaginatedPage({ params: Promise.resolve({ page: '19' }) })).rejects.toThrow('NEXT_NOT_FOUND');
    const outOfRangeMetadata = await generatePaginatedMetadata({ params: Promise.resolve({ page: '19' }) });
    expect(outOfRangeMetadata.alternates).toBeUndefined();
    expect(outOfRangeMetadata.robots).toEqual({ index: false, follow: true });

    loaderMocks.loadPublicNewsArchive.mockResolvedValue({
      data: archiveData({ category: '餐饮', items: [listItem('e1', '餐饮')], hasMore: true }),
      categories,
    });
    const categoryMetadata = await generateCategoryMetadata({ params: Promise.resolve({ category: '餐饮' }) });
    expect(categoryMetadata.alternates?.canonical).toBe(`/news/category/${encodeURIComponent('餐饮')}`);
    expect(categoryMetadata.title).toContain('餐饮');
    const categoryHtml = await render(await PublicNewsCategoryPage({ params: Promise.resolve({ category: '餐饮' }) }));
    expect(categoryHtml.querySelector('a[rel="next"]')?.getAttribute('href'))
      .toBe(`/news/category/${encodeURIComponent('餐饮')}/page/2`);

    loaderMocks.loadPublicNewsArchive.mockImplementation((category: string | null, page: number) => {
      if (category === '不存在分类') return Promise.resolve({ data: archiveData({ category, page, items: [] }), categories });
      if (category === '餐饮' && page === 2) {
        return Promise.resolve({ data: archiveData({ category, page, items: [listItem('e2', '餐饮')], hasMore: false }), categories });
      }
      return Promise.resolve({ data: archiveData({ category, page }), categories });
    });
    for (const badCategory of ['不存在分类', '餐饮/饮品', 'a?b', 'a#b', 'a%b', 'a\u0000b', '餐饮 ']) {
      await expect(PublicNewsCategoryPage({ params: Promise.resolve({ category: badCategory }) })).rejects.toThrow('NEXT_NOT_FOUND');
      const badMetadata = await generateCategoryMetadata({ params: Promise.resolve({ category: badCategory }) });
      expect(badMetadata.alternates).toBeUndefined();
      expect(badMetadata.robots).toEqual({ index: false, follow: true });
    }
    for (const badEncoded of [encodeURIComponent('餐饮/饮品'), '%252F', 'a%252Fb', '%E0%A4%A']) {
      await expect(PublicNewsCategoryPage({ params: Promise.resolve({ category: badEncoded }) })).rejects.toThrow('NEXT_NOT_FOUND');
      const badMetadata = await generateCategoryMetadata({ params: Promise.resolve({ category: badEncoded }) });
      expect(badMetadata.alternates).toBeUndefined();
      expect(badMetadata.robots).toEqual({ index: false, follow: true });
    }
    const encodedCategoryMetadata = await generateCategoryMetadata({ params: Promise.resolve({ category: encodeURIComponent('餐饮') }) });
    expect(encodedCategoryMetadata.alternates).toBeUndefined();
    expect(encodedCategoryMetadata.robots).toEqual({ index: false, follow: true });
    const categoryPage2 = await render(await PublicNewsCategoryPaginatedPage({ params: Promise.resolve({ category: '餐饮', page: '2' }) }));
    expect(categoryPage2.querySelector('a[rel="prev"]')?.getAttribute('href'))
      .toBe(`/news/category/${encodeURIComponent('餐饮')}`);
  });

  it('文章页提供归档/分类/工具回链与区分事实和分析的选址拓展视角', async () => {
    articleMocks.getPublicArticleDetail.mockResolvedValue(articleDetail);
    toolMocks.getPublicToolCategories.mockResolvedValue([{
      id: 'geo-location',
      label: '地理位置',
      tools: [{
        id: 't-poi', name: 'POI搜索', description: '获取 POI 点位数据。', href: 'https://poi.example.test',
        icon: 'map', status: 'active', tags: [], requiresPassword: false,
      }, {
        id: 't-ti', name: '受保护点位工具', description: '点位评估。', href: null,
        icon: 'map-pin', status: 'active', tags: [], requiresPassword: true,
      }],
    }]);

    const metadata = await generateArticleMetadata({ params: Promise.resolve({ id: 'event-seo-test' }) });
    expect(metadata.alternates?.canonical).toBe('/news/event-seo-test');
    expect(metadata.robots).toEqual({ index: true, follow: true });

    const html = await render(await PublicNewsDetailPage({ params: Promise.resolve({ id: 'event-seo-test' }) }));
    expect(html.querySelector('a[href="/news"]')).not.toBeNull();
    expect(html.querySelector(`a[href="/news/category/${encodeURIComponent('餐饮')}"]`)).not.toBeNull();
    expect(html.querySelector('a[href="/tools"]')).not.toBeNull();
    expect(html.querySelector('a[href="https://poi.example.test"]')).not.toBeNull();
    expect(html.querySelector('a[href="https://lat.example.test"]')).toBeNull();
    expect(html.textContent).not.toContain('受保护点位工具');
    expect(html.textContent).toContain('选址核对建议');
    expect(html.textContent).toContain('分析 / 非原文事实');
    expect(html.textContent).toContain('原文事实以文章内容及原始来源为准');
    expect(html.textContent).toContain('核对门店模型');
    expect(html.textContent).not.toContain('事实依据');
    expect(html.textContent).not.toContain('本页未含');
    expect(html.textContent).not.toContain('标题出现开店');

    const expansion = await render(
      <PublicArticleExpansion
        article={{
          title: '示例品牌完成新一轮融资',
          category: '零售',
          summary: '摘要',
          keyPoints: [],
        }}
        relatedTools={[]}
      />,
    );
    expect(expansion.textContent).toContain('分析 / 非原文事实');
    expect(expansion.textContent).toContain('核对门店模型');
    expect(expansion.querySelector('a[href*="/news/category/"]')).toBeNull();
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = '';

    const empty = await render(
      <PublicArticleExpansion
        article={{ title: '', category: '', summary: '', keyPoints: [] }}
        relatedTools={[]}
      />,
    );
    expect(empty.innerHTML).toBe('');
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = '';

    const unknownCategory = await render(
      <PublicArticleExpansion
        article={{ title: '其他动态', category: '其他', summary: '摘要', keyPoints: [] }}
        relatedTools={[]}
      />,
    );
    expect(unknownCategory.innerHTML).toBe('');
  });
});
