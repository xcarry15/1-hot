import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { publicEventWhere, publicEventGateSql, publicRepresentativeGateSql } from '@/lib/public-visibility';
import {
  hasMorePublicArchivePage,
  isUsableArchiveCategory,
  normalizeArchiveCategory,
  PUBLIC_ARCHIVE_MAX_CATEGORIES,
  PUBLIC_ARCHIVE_MAX_CATEGORY_LENGTH,
  PUBLIC_ARCHIVE_MAX_PAGE,
  PUBLIC_ARCHIVE_PAGE_SIZE,
  PUBLIC_SITEMAP_BATCH_SIZE,
  PUBLIC_SITEMAP_MAX_URLS,
} from '@/lib/public-archive-url';
import type { PublicArticleListItemDto } from '@/contracts/public-articles';

const EXCERPT_MAX_LENGTH = 180;

export interface PublicArchiveCategory {
  name: string;
  count: number;
}

export interface PublicArchivePageData {
  page: number;
  category: string | null;
  items: PublicArticleListItemDto[];
  hasMore: boolean;
}

export interface PublicSitemapArticle {
  id: string;
  category: string;
  lastModified: Date;
}

const archiveRowSelect = {
  id: true,
  firstSeenAt: true,
  articleCount: true,
  publicSortAt: true,
  representativeArticle: {
    select: {
      id: true,
      title: true,
      originalSource: true,
      summary: true,
      brand: true,
      category: true,
      score: true,
      publishedAt: true,
      createdAt: true,
      source: { select: { id: true, name: true, type: true } },
    },
  },
} as const;

type ArchiveEventRow = Prisma.EventGetPayload<{ select: typeof archiveRowSelect }>;

function toExcerpt(summary: string): string {
  const text = summary.replace(/\s+/g, ' ').trim();
  return text.length > EXCERPT_MAX_LENGTH ? `${text.slice(0, EXCERPT_MAX_LENGTH)}…` : text;
}

function serializeArchiveRow(row: ArchiveEventRow): PublicArticleListItemDto | null {
  const article = row.representativeArticle;
  if (!article) return null;
  return {
    id: row.id,
    title: article.title,
    originalSource: article.originalSource,
    excerpt: toExcerpt(article.summary),
    brand: article.brand,
    category: normalizeArchiveCategory(article.category),
    score: article.score,
    publishedAt: article.publishedAt?.toISOString() ?? null,
    createdAt: row.firstSeenAt.toISOString(),
    sourceCount: row.articleCount,
    source: article.source,
  };
}

function publicArticlePredicate(category?: string | null): Prisma.Sql {
  const normalizedCategory = normalizeArchiveCategory(category);
  return Prisma.sql`
    ${publicRepresentativeGateSql('a', 's')}
    ${normalizedCategory ? Prisma.sql`AND TRIM(a.category) = ${normalizedCategory}` : Prisma.empty}
  `;
}

export function buildPublicArchiveCategoriesSql(): Prisma.Sql {
  return Prisma.sql`
    SELECT TRIM(a.category) AS category, COUNT(*) AS count
    FROM events e INDEXED BY events_publicStatus_publicSortAt_idx
    CROSS JOIN articles a ON a.id = e.representativeArticleId
    CROSS JOIN sources s ON s.id = a.sourceId
    WHERE ${publicEventGateSql('e')}
    AND ${publicArticlePredicate()}
    AND TRIM(a.category) <> ''
    AND LENGTH(TRIM(a.category)) <= ${PUBLIC_ARCHIVE_MAX_CATEGORY_LENGTH}
    AND instr(TRIM(a.category), '/') = 0
    AND instr(TRIM(a.category), '?') = 0
    AND instr(TRIM(a.category), '#') = 0
    AND instr(TRIM(a.category), '%') = 0
    GROUP BY TRIM(a.category)
    ORDER BY COUNT(*) DESC, TRIM(a.category) ASC
    LIMIT ${PUBLIC_ARCHIVE_MAX_CATEGORIES * 2}
  `;
}

export function buildPublicArchivePageIdsSql(params: {
  category?: string | null;
  offset?: number;
  limit?: number;
} = {}): Prisma.Sql {
  const category = normalizeArchiveCategory(params.category) || null;
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const limit = Math.max(1, Math.min(500, Math.floor(params.limit ?? PUBLIC_ARCHIVE_PAGE_SIZE + 1)));
  return Prisma.sql`
    SELECT e.id
    FROM events e INDEXED BY events_publicStatus_publicSortAt_idx
    WHERE ${publicEventGateSql('e')}
    AND EXISTS (
      SELECT 1 FROM articles a JOIN sources s ON s.id = a.sourceId
      WHERE a.id = e.representativeArticleId AND ${publicArticlePredicate(category)}
    )
    ORDER BY e.publicSortAt DESC, e.id DESC
    LIMIT ${limit} OFFSET ${offset}
  `;
}

export async function listPublicArchiveCategories(): Promise<PublicArchiveCategory[]> {
  const rows = await db.$queryRaw<Array<{ category: string | null; count: bigint | number }>>(
    buildPublicArchiveCategoriesSql(),
  );
  return rows
    .map((row) => ({
      name: normalizeArchiveCategory(row.category),
      count: Number(row.count),
    }))
    .filter((row) => isUsableArchiveCategory(row.name))
    .slice(0, PUBLIC_ARCHIVE_MAX_CATEGORIES);
}

export async function getPublicArchivePage(params: {
  page: number;
  category?: string | null;
}): Promise<PublicArchivePageData> {
  const page = Number.isSafeInteger(params.page) && params.page > 0 ? params.page : 1;
  const category = normalizeArchiveCategory(params.category) || null;
  if (page > PUBLIC_ARCHIVE_MAX_PAGE || (category && !isUsableArchiveCategory(category))) {
    return { page, category, items: [], hasMore: false };
  }
  const offset = (page - 1) * PUBLIC_ARCHIVE_PAGE_SIZE;
  const ids = await db.$queryRaw<Array<{ id: string }>>(
    buildPublicArchivePageIdsSql({ category, offset, limit: PUBLIC_ARCHIVE_PAGE_SIZE + 1 }),
  );
  if (ids.length === 0) {
    return { page, category, items: [], hasMore: false };
  }

  const hasMore = hasMorePublicArchivePage(page, ids.length);
  const pageIds = ids.slice(0, PUBLIC_ARCHIVE_PAGE_SIZE).map((row) => row.id);
  const rows = await db.event.findMany({
    where: { ...publicEventWhere, id: { in: pageIds } },
    select: archiveRowSelect,
    orderBy: [{ publicSortAt: 'desc' }, { id: 'desc' }],
    take: PUBLIC_ARCHIVE_PAGE_SIZE,
  });
  const items = rows
    .map(serializeArchiveRow)
    .filter((item): item is PublicArticleListItemDto => item !== null);

  return { page, category, items, hasMore };
}

type SitemapRow = {
  id: string;
  category: string | null;
  publicSortAt: Date | string | number | null;
  lastSeenAt: Date | string | number | null;
  publicContentUpdatedAt: Date | string | number | null;
};

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function toSitemapArticle(row: SitemapRow): PublicSitemapArticle | null {
  const lastModified = toDate(row.publicContentUpdatedAt)
    ?? toDate(row.lastSeenAt)
    ?? toDate(row.publicSortAt);
  if (!lastModified) return null;
  const category = normalizeArchiveCategory(row.category);
  return {
    id: row.id,
    category: isUsableArchiveCategory(category) ? category : '',
    lastModified,
  };
}

export function buildPublicSitemapQuery(params: {
  limit: number;
  cursor?: { publicSortAt: Date; id: string } | null;
  nullSortAt?: boolean;
  nullCursorId?: string | null;
}): Prisma.Sql {
  const limit = Math.max(1, Math.min(500, Math.floor(params.limit)));
  const nullSortAt = params.nullSortAt === true;
  return Prisma.sql`
    SELECT e.id, a.category, e.publicSortAt, e.lastSeenAt, a.publicContentUpdatedAt
    FROM events e INDEXED BY events_publicStatus_publicSortAt_idx
    CROSS JOIN articles a ON a.id = e.representativeArticleId
    CROSS JOIN sources s ON s.id = a.sourceId
    WHERE ${publicEventGateSql('e')}
    AND ${publicRepresentativeGateSql('a', 's')}
    AND ${nullSortAt ? Prisma.sql`e.publicSortAt IS NULL` : Prisma.sql`e.publicSortAt IS NOT NULL`}
    ${nullSortAt
      ? params.nullCursorId ? Prisma.sql`AND e.id < ${params.nullCursorId}` : Prisma.empty
      : params.cursor ? Prisma.sql`AND (e.publicSortAt, e.id) < (${params.cursor.publicSortAt}, ${params.cursor.id})` : Prisma.empty}
    ORDER BY ${nullSortAt ? Prisma.sql`e.id DESC` : Prisma.sql`e.publicSortAt DESC, e.id DESC`}
    LIMIT ${limit}
  `;
}

/**
 * Bounded keyset scan of currently public events for the dynamic sitemap.
 * The batch size is capped and cursors must strictly advance; the total item
 * limit also protects the 50,000-URL protocol boundary.
 */
export async function listPublicSitemapArticles(options: {
  limit?: number;
  batchSize?: number;
} = {}): Promise<PublicSitemapArticle[]> {
  const maxItems = Number.isSafeInteger(options.limit) && (options.limit ?? 0) > 0
    ? Math.min(options.limit as number, PUBLIC_SITEMAP_MAX_URLS)
    : PUBLIC_SITEMAP_MAX_URLS;
  const batchSize = Number.isSafeInteger(options.batchSize) && (options.batchSize ?? 0) > 0
    ? Math.min(options.batchSize as number, PUBLIC_SITEMAP_BATCH_SIZE)
    : PUBLIC_SITEMAP_BATCH_SIZE;
  const articles: PublicSitemapArticle[] = [];
  const appendRows = (rows: SitemapRow[]): void => {
    for (const row of rows) {
      if (articles.length >= maxItems) return;
      const article = toSitemapArticle(row);
      if (article) articles.push(article);
    }
  };

  let cursor: { publicSortAt: Date; id: string } | null = null;
  let previousKey: string | null = null;
  while (articles.length < maxItems) {
    const rows: SitemapRow[] = await db.$queryRaw<SitemapRow[]>(
      buildPublicSitemapQuery({ limit: batchSize, cursor, nullSortAt: false }),
    );
    appendRows(rows);
    if (articles.length >= maxItems || rows.length < batchSize) break;
    const last: SitemapRow = rows[rows.length - 1];
    const publicSortAt = toDate(last.publicSortAt);
    if (!publicSortAt || !last.id) break;
    const nextKey = `${publicSortAt.getTime()}|${last.id}`;
    if (nextKey === previousKey) break;
    previousKey = nextKey;
    cursor = { publicSortAt, id: last.id };
  }

  if (articles.length < maxItems) {
    let nullCursorId: string | null = null;
    while (articles.length < maxItems) {
      const rows: SitemapRow[] = await db.$queryRaw<SitemapRow[]>(
        buildPublicSitemapQuery({ limit: batchSize, nullSortAt: true, nullCursorId }),
      );
      appendRows(rows);
      if (articles.length >= maxItems || rows.length < batchSize) break;
      const lastId: string = rows[rows.length - 1].id;
      if (!lastId || lastId === nullCursorId) break;
      nullCursorId = lastId;
    }
  }

  return articles;
}

export { PUBLIC_ARCHIVE_PAGE_SIZE };
