import { describe, expect, it } from 'vitest';
import {
  archiveCategoryPath,
  archivePagePath,
  hasMorePublicArchivePage,
  isUsableArchiveCategory,
  parseArchivePageNumber,
  PUBLIC_ARCHIVE_MAX_PAGE,
  PUBLIC_ARCHIVE_PAGE_SIZE,
  PUBLIC_SITEMAP_MAX_URLS,
} from '@/lib/public-archive-url';
import { buildPublicSitemapEntries, type PublicSitemapArticleInput } from '@/lib/public-sitemap';

function article(index: number, category = '餐饮'): PublicSitemapArticleInput {
  return {
    id: `e-${index}`,
    category,
    lastModified: new Date(Date.UTC(2026, 11, 1, 0, index % 60, index % 60)),
  };
}

describe('归档 URL 边界与分类名校验', () => {
  it('拒绝路径分隔符、查询符号、百分号、控制字符、过长和带边缘空白的分类', () => {
    for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a?b', 'a#b', 'a%b', 'a\u0000b', 'a\nb', ' 餐饮', '餐饮 ', 'x'.repeat(61)]) {
      expect(isUsableArchiveCategory(bad), `${JSON.stringify(bad)} 应无效`).toBe(false);
    }
    for (const good of ['餐饮', '餐饮 零售', 'Coffee & Tea', '咖啡-茶饮', 'x'.repeat(60)]) {
      expect(isUsableArchiveCategory(good), `${good} 应有效`).toBe(true);
    }
    expect(archiveCategoryPath('餐饮')).toBe(`/news/category/${encodeURIComponent('餐饮')}`);
    expect(archiveCategoryPath('餐饮/饮品')).toBeNull();
    expect(archiveCategoryPath(encodeURIComponent('餐饮'))).toBeNull();
    expect(archivePagePath(1)).toBe('/news');
    expect(archivePagePath(2)).toBe('/news/page/2');
    expect(archivePagePath(PUBLIC_ARCHIVE_MAX_PAGE)).toBe(`/news/page/${PUBLIC_ARCHIVE_MAX_PAGE}`);
    expect(archivePagePath(PUBLIC_ARCHIVE_MAX_PAGE + 1)).toBeNull();
    expect(archivePagePath(1, '餐饮')).toBe(`/news/category/${encodeURIComponent('餐饮')}`);
    expect(archivePagePath(2, '餐饮')).toBe(`/news/category/${encodeURIComponent('餐饮')}/page/2`);
    expect(archivePagePath(2, 'a/b')).toBeNull();
    expect(parseArchivePageNumber('500')).toBe(500);
    expect(parseArchivePageNumber('501')).toBeNull();
    expect(parseArchivePageNumber('0')).toBeNull();
    expect(parseArchivePageNumber('01')).toBeNull();
  });

  it('最后一页不再产生 hasMore，普通边界保持正常', () => {
    expect(hasMorePublicArchivePage(1, PUBLIC_ARCHIVE_PAGE_SIZE)).toBe(false);
    expect(hasMorePublicArchivePage(1, PUBLIC_ARCHIVE_PAGE_SIZE + 1)).toBe(true);
    expect(hasMorePublicArchivePage(PUBLIC_ARCHIVE_MAX_PAGE - 1, PUBLIC_ARCHIVE_PAGE_SIZE + 1)).toBe(true);
    expect(hasMorePublicArchivePage(PUBLIC_ARCHIVE_MAX_PAGE, PUBLIC_ARCHIVE_PAGE_SIZE + 1)).toBe(false);
  });
});

describe('sitemap 构建协议边界', () => {
  it('严格限制总 URL 不超过 50000 且 URL 去重', () => {
    const baseUrl = new URL('https://hot.kfxz.cn');
    const articles = Array.from({ length: PUBLIC_SITEMAP_MAX_URLS + 5_000 }, (_, index) => article(index));
    const entries = buildPublicSitemapEntries(baseUrl, articles);
    expect(entries).toHaveLength(PUBLIC_SITEMAP_MAX_URLS);
    expect(new Set(entries.map((entry) => entry.url)).size).toBe(entries.length);
    const small = buildPublicSitemapEntries(baseUrl, articles.slice(0, 20), 6);
    expect(small).toHaveLength(6);
    expect(buildPublicSitemapEntries(baseUrl, [], 0)).toEqual([]);
  });

  it('归档与分类分页不超过 500 页，非法分类不生成 sitemap 入口，并保留真实 lastmod', () => {
    const baseUrl = new URL('https://hot.kfxz.cn');
    const articles = Array.from({ length: 6_001 }, (_, index) => article(index, index < 6_000 ? '餐饮' : '餐饮/饮品'));
    const entries = buildPublicSitemapEntries(baseUrl, articles);
    const urls = entries.map((entry) => entry.url);
    expect(urls).toContain('https://hot.kfxz.cn/news/page/500');
    expect(urls).not.toContain('https://hot.kfxz.cn/news/page/501');
    expect(urls).toContain(`https://hot.kfxz.cn/news/category/${encodeURIComponent('餐饮')}/page/500`);
    expect(urls).not.toContain(`https://hot.kfxz.cn/news/category/${encodeURIComponent('餐饮')}/page/501`);
    expect(urls.some((url) => url.includes(encodeURIComponent('餐饮/饮品')))).toBe(false);
    expect(entries.find((entry) => entry.url === 'https://hot.kfxz.cn/')?.lastModified)
      .toEqual(new Date(Math.max(...articles.map((item) => item.lastModified.getTime()))));
  });
});
