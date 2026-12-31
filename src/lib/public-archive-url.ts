export const PUBLIC_ARCHIVE_PAGE_SIZE = 12;
export const PUBLIC_ARCHIVE_MAX_PAGE = 500;
export const PUBLIC_ARCHIVE_MAX_CATEGORIES = 100;
export const PUBLIC_ARCHIVE_MAX_CATEGORY_LENGTH = 60;
export const PUBLIC_SITEMAP_MAX_URLS = 50_000;
export const PUBLIC_SITEMAP_BATCH_SIZE = 200;

export function normalizeArchiveCategory(value: string | null | undefined): string {
  return (value ?? '').trim();
}

/**
 * 分类名直接映射到单个路径段。Next 已对动态参数解码一次，因此这里不再二次解码；
 * 原始分类名禁止路径分隔符、查询/片段符号、百分号和前后空白歧义。
 */
export function isUsableArchiveCategory(value: string): boolean {
  const category = normalizeArchiveCategory(value);
  if (category !== value) return false;
  return category.length > 0
    && category.length <= PUBLIC_ARCHIVE_MAX_CATEGORY_LENGTH
    && category !== '.'
    && category !== '..'
    && !/[%/\\?#\u0000-\u001f\u007f]/.test(category);
}

export function hasMorePublicArchivePage(page: number, rowCount: number): boolean {
  return Number.isSafeInteger(page)
    && page >= 1
    && page < PUBLIC_ARCHIVE_MAX_PAGE
    && rowCount > PUBLIC_ARCHIVE_PAGE_SIZE;
}

/**
 * 页面 params 可能由 Next 编码一次传入；只解码一次，随后立即按合法分类名校验。
 * 不递归解码：解码后仍含 `%`、`/`、`?`、`#`、控制字符或边缘空白的一律拒绝，
 * 避免 `%2F` / `%252F` 等二次解码绕过路径段边界。
 */
export function decodeArchiveCategoryParam(value: string): string | null {
  if (!value) return null;
  let decoded = value;
  if (value.includes('%')) {
    try {
      decoded = decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  return isUsableArchiveCategory(decoded) ? decoded : null;
}

export function parseArchivePageNumber(value: string | null | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const page = Number(value);
  if (!Number.isSafeInteger(page) || page < 1 || page > PUBLIC_ARCHIVE_MAX_PAGE) return null;
  return page;
}

export function archiveCategoryPath(category: string): string | null {
  const normalized = normalizeArchiveCategory(category);
  if (!isUsableArchiveCategory(normalized)) return null;
  return `/news/category/${encodeURIComponent(normalized)}`;
}

export function archivePagePath(page: number, category?: string | null): string | null {
  if (!Number.isSafeInteger(page) || page < 1 || page > PUBLIC_ARCHIVE_MAX_PAGE) return null;
  const normalizedCategory = normalizeArchiveCategory(category);
  if (normalizedCategory) {
    const base = archiveCategoryPath(normalizedCategory);
    if (!base) return null;
    return page === 1 ? base : `${base}/page/${page}`;
  }
  return page === 1 ? '/news' : `/news/page/${page}`;
}
