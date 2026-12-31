import { createHash } from 'node:crypto';
import { db } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { parseJsonArray, stripHtml } from '@/lib/shared/article-codecs';
import { getPublicDateKey } from '@/lib/shared/public-date';
import { recordPublicEventOriginalClick, recordPublicEventView } from '@/lib/public-view-service';
import { getRelatedArticlesFor } from '@/lib/article-related-service';
import { publicEventGateSql, publicEventWhere, publicRepresentativeGateSql } from '@/lib/public-visibility';
import {
  publicArticleDetailCache,
  revisionEntryFor,
  publicArticleListCache,
} from '@/lib/public-article-cache';
import type {
  PublicArticleDateGroupDto,
  PublicArticleDetailDto,
  PublicArticleFeedRevisionDto,
  PublicArticleListItemDto,
  PublicArticleListResponseDto,
} from '@/contracts/public-articles';

const PUBLIC_PAGE_SIZE = 12;
const PUBLIC_CACHE_TTL_MS = 60_000;
const PUBLIC_DETAIL_CACHE_TTL_MS = 30_000;
const PUBLIC_MAX_ROWS_PER_DATE = 250;
const PUBLIC_EXCERPT_MAX_LENGTH = 180;

type PublicArticleListParams = { search?: string; cursor?: string };

type PublicArticleCursor = {
  publicSortAt: Date;
  id: string;
};

const representativeListSelect = {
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
} as const;

const representativeDetailSelect = {
  ...representativeListSelect,
  eventId: true,
  url: true,
  cleanContent: true,
  keyPoints: true,
  publicContentUpdatedAt: true,
} as const;

type PublicEventListRow = Prisma.EventGetPayload<{
  select: {
    id: true;
    firstSeenAt: true;
    lastSeenAt: true;
    articleCount: true;
    representativeArticle: { select: typeof representativeListSelect };
  };
}>;

export { publicEventWhere } from '@/lib/public-visibility';

function normalizeText(value: string | undefined, maxLength: number): string {
  return value?.trim().slice(0, maxLength) ?? '';
}

function toExcerpt(summary: string, cleanContent = ''): string {
  const text = (summary || stripHtml(cleanContent)).replace(/\s+/g, ' ').trim();
  return text.length > PUBLIC_EXCERPT_MAX_LENGTH
    ? `${text.slice(0, PUBLIC_EXCERPT_MAX_LENGTH)}…`
    : text;
}

type SortablePublicEventRow = {
  firstSeenAt: Date;
  representativeArticle: {
    publishedAt: Date | null;
  } | null;
};

function effectiveDate(row: SortablePublicEventRow): Date {
  return row.representativeArticle!.publishedAt ?? row.firstSeenAt;
}

function serializeEvent(row: PublicEventListRow, cleanContent = ''): PublicArticleListItemDto {
  const article = row.representativeArticle!;
  return {
    id: row.id,
    title: article.title,
    originalSource: article.originalSource,
    excerpt: toExcerpt(article.summary, cleanContent),
    brand: article.brand,
    category: article.category,
    score: article.score,
    publishedAt: article.publishedAt?.toISOString() ?? null,
    createdAt: row.firstSeenAt.toISOString(),
    sourceCount: row.articleCount,
    source: article.source,
  };
}

function sortEvents(left: SortablePublicEventRow, right: SortablePublicEventRow): number {
  const dateKey = getPublicDateKey(effectiveDate(right)).localeCompare(getPublicDateKey(effectiveDate(left)));
  if (dateKey !== 0) return dateKey;
  return effectiveDate(right).getTime() - effectiveDate(left).getTime();
}

function encodeCursor(row: { publicSortAt: Date | null; id: string }): string | null {
  if (!row.publicSortAt) return null;
  return Buffer.from(JSON.stringify([row.publicSortAt.toISOString(), row.id])).toString('base64url');
}

function decodeCursor(value: string | undefined): PublicArticleCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return null;
    const publicSortAt = new Date(parsed[0]);
    if (Number.isNaN(publicSortAt.getTime()) || !parsed[1]) return null;
    return { publicSortAt, id: parsed[1] };
  } catch {
    return null;
  }
}

// 与 publicEventWhere 对照。列表用相关子查询逐条核验，避免 SQLite 为 13 条卡片
// 预扫整个文章表构造 Bloom filter。修订需要来源字段，按事件顺序直接关联。
function publicFeedSql(search: string, order: 'page' | 'revision') {
  const pattern = `%${search}%`;
  const eligible = Prisma.sql`
    ${publicRepresentativeGateSql('a', 's')}
    ${search ? Prisma.sql`AND (a.title LIKE ${pattern} OR a.summary LIKE ${pattern} OR a.brand LIKE ${pattern})` : Prisma.empty}
  `;
  const event = publicEventGateSql('e');
  if (order === 'page') {
    return Prisma.sql`
      FROM events e INDEXED BY events_publicStatus_publicSortAt_idx
      WHERE ${event} AND EXISTS (
        SELECT 1 FROM articles a JOIN sources s ON s.id = a.sourceId
        WHERE a.id = e.representativeArticleId AND ${eligible}
      )
    `;
  }
  return Prisma.sql`
    -- 修订按 e.id 顺序分批读取，保留事件表优先的 CROSS JOIN 与布尔门禁。
    FROM events e
    CROSS JOIN articles a ON a.id = e.representativeArticleId
    CROSS JOIN sources s ON s.id = a.sourceId
    WHERE (${event}) IS TRUE AND ${eligible}
  `;
}

export function buildPublicFeedIdsSql(params: {
  search?: string;
  cursor?: PublicArticleCursor | null;
  limit?: number;
} = {}): Prisma.Sql {
  const search = normalizeText(params.search, 100);
  const cursor = params.cursor ?? null;
  const limit = Math.max(1, Math.min(500, Math.floor(params.limit ?? PUBLIC_PAGE_SIZE + 1)));
  return Prisma.sql`
    SELECT e.id ${publicFeedSql(search, 'page')}
    ${cursor ? Prisma.sql`AND (e.publicSortAt, e.id) < (${cursor.publicSortAt}, ${cursor.id})` : Prisma.empty}
    ORDER BY e.publicSortAt DESC, e.id DESC LIMIT ${limit}
  `;
}

async function buildList(params: PublicArticleListParams): Promise<PublicArticleListResponseDto> {
  return db.$transaction((tx) => buildListInTransaction(tx, params));
}

async function buildListInTransaction(tx: Prisma.TransactionClient, params: PublicArticleListParams): Promise<PublicArticleListResponseDto> {
  const search = normalizeText(params.search, 100);
  const cursor = decodeCursor(params.cursor);
  // 先按索引确定至多 13 个公开事件，避免 ORM 关联排序扫描整个结果集。
  const ids = await tx.$queryRaw<{ id: string }[]>(buildPublicFeedIdsSql({ search, cursor }));
  const rows = await tx.event.findMany({
    where: { id: { in: ids.map(({ id }) => id) } },
    select: {
      id: true,
      firstSeenAt: true,
      lastSeenAt: true,
      articleCount: true,
      publicSortAt: true,
      representativeArticle: { select: representativeListSelect },
    },
    orderBy: [{ publicSortAt: 'desc' }, { id: 'desc' }],
    take: PUBLIC_PAGE_SIZE + 1,
  });
  const hasMore = rows.length > PUBLIC_PAGE_SIZE;
  const eligible = rows.slice(0, PUBLIC_PAGE_SIZE);
  const grouped = new Map<string, PublicEventListRow[]>();
  for (const row of eligible) {
    const key = getPublicDateKey(effectiveDate(row));
    const rows = grouped.get(key) ?? [];
    rows.push(row);
    grouped.set(key, rows);
  }
  const groups: PublicArticleDateGroupDto[] = [...grouped.entries()].map(([date, dateRows]) => ({
    date,
    count: dateRows.length,
    items: dateRows.map((row) => serializeEvent(row)),
  }));
  const revision = await readPublicFeedRevision(tx, search);
  const total = revision.total;
  const lastRow = eligible.at(-1);
  return {
    total,
    revision: revision.revision,
    groups,
    displayedArticleCount: groups.reduce((count, group) => count + group.items.length, 0),
    displayedDateCount: groups.length,
    nextCursor: hasMore && lastRow ? encodeCursor(lastRow) : null,
    hasMore,
  };
}

const REVISION_BATCH_SIZE = 500;

type RevisionRow = {
  id: string;
  articleCount: bigint | number;
  publicSortAt: Date | null;
  representativeArticleId: string;
  publicContentUpdatedAt: Date | null;
  sourceName: string;
  sourceType: string;
};

async function readPublicFeedRevision(tx: Prisma.TransactionClient, search: string): Promise<PublicArticleFeedRevisionDto> {
  // 只有在同一读事务中验证版本后才能复用结果。缓存只保存已算完的值，
  // 不等待其他事务中的 Promise，避免队列自锁。版本行缺失时保守地重新计算。
  const entry = revisionEntryFor(search);
  const marker = await tx.publicFeedVersion.findUnique({ where: { id: 1 } });
  if (marker && marker.version === entry.snapshot?.version) return entry.snapshot.result;

  const hash = createHash('sha256');
  let cursor: string | undefined;
  let total = 0;
  while (true) {
    const rows: RevisionRow[] = await tx.$queryRaw`
      SELECT e.id, e.articleCount, e.publicSortAt, e.representativeArticleId,
             a.publicContentUpdatedAt, s.name AS sourceName, s.type AS sourceType
      ${publicFeedSql(search, 'revision')}
        ${cursor === undefined ? Prisma.empty : Prisma.sql`AND e.id > ${cursor}`}
      ORDER BY e.id ASC LIMIT ${REVISION_BATCH_SIZE}
    `;
    // 保留原 Prisma 投影的嵌套结构、属性顺序及日期序列化，避免升级导致虚假更新。
    for (const row of rows) {
      hash.update(JSON.stringify({
        id: row.id,
        articleCount: Number(row.articleCount),
        publicSortAt: row.publicSortAt,
        representativeArticleId: row.representativeArticleId,
        representativeArticle: {
          publicContentUpdatedAt: row.publicContentUpdatedAt,
          source: { name: row.sourceName, type: row.sourceType },
        },
      }) + '\n');
    }
    total += rows.length;
    if (rows.length < REVISION_BATCH_SIZE) break;
    cursor = rows[rows.length - 1].id;
  }
  const result = { total, revision: hash.digest('hex') };
  if (marker) entry.snapshot = { version: marker.version, result };
  return result;
}

export async function getPublicArticleFeedRevision(params: Pick<PublicArticleListParams, 'search'> = {}): Promise<PublicArticleFeedRevisionDto> {
  const search = normalizeText(params.search, 100);
  const entry = revisionEntryFor(search);
  if (entry.probe && entry.probe.expiresAt > Date.now()) return entry.probe.value;
  const value = db.$transaction((tx) => readPublicFeedRevision(tx, search));
  entry.probe = { value, expiresAt: Date.now() + 15_000 };
  void value.catch(() => {
    if (entry.probe?.value === value) delete entry.probe;
  });
  return value;
}

export async function listPublicArticles(params: PublicArticleListParams = {}): Promise<PublicArticleListResponseDto> {
  const key = JSON.stringify({ search: normalizeText(params.search, 100), cursor: params.cursor ?? '' });
  const existing = publicArticleListCache.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.value;
  const value = buildList(params);
  publicArticleListCache.set(key, { value, expiresAt: Date.now() + PUBLIC_CACHE_TTL_MS });
  void value.catch(() => {
    if (publicArticleListCache.get(key)?.value === value) publicArticleListCache.delete(key);
  });
  return value;
}

async function buildPublicArticleDetail(id: string): Promise<PublicArticleDetailDto | null> {
  const [row] = await db.event.findMany({
    where: { ...publicEventWhere, id },
    select: {
      id: true,
      firstSeenAt: true,
      lastSeenAt: true,
      articleCount: true,
      publicDateKey: true,
      representativeArticle: { select: representativeDetailSelect },
    },
    take: 1,
  });
  if (!row?.representativeArticle) return null;
  const article = row.representativeArticle!;
  const [sameDateRows, recentArticleRows] = await Promise.all([
    db.event.findMany({
      where: { ...publicEventWhere, publicDateKey: row.publicDateKey },
      select: {
        id: true,
        firstSeenAt: true,
        publicSortAt: true,
        representativeArticle: { select: { title: true, publishedAt: true } },
      },
      orderBy: [{ publicSortAt: 'desc' }, { id: 'desc' }],
      take: PUBLIC_MAX_ROWS_PER_DATE,
    }),
    getRelatedArticlesFor(article, undefined, { visibility: 'public' }),
  ]);
  // 发布时 publicSortAt 已按 publishedAt ?? firstSeenAt 写入。正常数据直接沿用
  // 数据库顺序定位相邻行，仅在旧数据投影有偏差时按原有效日期规则重排。
  const sortedNavigation = sameDateRows.filter((candidate) => candidate.representativeArticle);
  if (sortedNavigation.some((candidate) => candidate.publicSortAt?.getTime() !== effectiveDate(candidate).getTime())) {
    sortedNavigation.sort(sortEvents);
  }
  const index = sortedNavigation.findIndex((candidate) => candidate.id === id);
  const [newerBoundary, olderBoundary] = await Promise.all([
    index === 0
      ? db.event.findFirst({
          where: { ...publicEventWhere, publicDateKey: { gt: row.publicDateKey } },
          orderBy: [{ publicDateKey: 'asc' }, { publicSortAt: 'asc' }, { id: 'asc' }],
          select: { id: true, representativeArticle: { select: { title: true } } },
        })
      : Promise.resolve(null),
    index === sortedNavigation.length - 1
      ? db.event.findFirst({
          where: { ...publicEventWhere, publicDateKey: { lt: row.publicDateKey } },
          orderBy: [{ publicDateKey: 'desc' }, { publicSortAt: 'desc' }, { id: 'desc' }],
          select: { id: true, representativeArticle: { select: { title: true } } },
        })
      : Promise.resolve(null),
  ]);
  const recentArticles = recentArticleRows.map((candidate) => ({
    id: candidate.id,
    eventId: candidate.eventId ?? row.id,
    title: candidate.title,
    score: candidate.score,
    publishedAt: candidate.publishedAt?.toISOString() ?? null,
    createdAt: candidate.createdAt.toISOString(),
    url: candidate.url,
    relation: candidate.relation,
    source: candidate.source,
  }));
  return {
    ...serializeEvent(row, article.cleanContent),
    url: article.url,
    summary: article.summary,
    keyPoints: parseJsonArray(article.keyPoints),
    recentArticles,
    navigation: {
      previous: index > 0
        ? { id: sortedNavigation[index - 1].id, title: sortedNavigation[index - 1].representativeArticle!.title }
        : newerBoundary?.representativeArticle
          ? { id: newerBoundary.id, title: newerBoundary.representativeArticle.title }
          : null,
      next: index >= 0 && index + 1 < sortedNavigation.length
        ? { id: sortedNavigation[index + 1].id, title: sortedNavigation[index + 1].representativeArticle!.title }
        : olderBoundary?.representativeArticle
          ? { id: olderBoundary.id, title: olderBoundary.representativeArticle.title }
          : null,
    },
  };
}

export async function getPublicArticleDetail(id: string): Promise<PublicArticleDetailDto | null> {
  const existing = publicArticleDetailCache.get(id);
  if (existing) {
    // 详情正文可以短暂缓存，但公开资格属于访问门禁，必须以当前数据库状态为准。
    // 这样来源关闭、人工隐藏或 Event 撤回后，不会继续返回缓存中的正文。
    const eligible = await db.event.findFirst({
      where: { ...publicEventWhere, id },
      select: { id: true },
    });
    if (!eligible) {
      publicArticleDetailCache.delete(id);
      return null;
    }
    return existing.value;
  }
  const value = buildPublicArticleDetail(id);
  publicArticleDetailCache.set(id, { value, expiresAt: Date.now() + PUBLIC_DETAIL_CACHE_TTL_MS });
  void value.catch(() => {
    if (publicArticleDetailCache.get(id)?.value === value) publicArticleDetailCache.delete(id);
  });
  return value;
}

export async function recordPublicArticleView(id: string): Promise<void> {
  const event = await db.event.findFirst({
    where: { ...publicEventWhere, id },
    select: { id: true, representativeArticle: { select: { sourceId: true } } },
  });
  if (!event?.representativeArticle) return;
  try {
    await recordPublicEventView(event.id, event.representativeArticle.sourceId);
  } catch (error) {
    // 浏览统计不能让公开文章本身变成 5xx；写入函数已经处理短暂 SQLite 锁，
    // 这里只记录最终基础设施故障以便运维发现。
    console.error('[public-interaction] failed to record view:', error);
  }
}

export async function listPublicArticleIds(): Promise<Array<{ id: string; updatedAt: Date }>> {
  const events = await db.event.findMany({
    where: publicEventWhere,
    select: {
      id: true,
      lastSeenAt: true,
      representativeArticle: { select: { publicContentUpdatedAt: true } },
    },
  });
  return events.map((event) => ({ id: event.id, updatedAt: event.representativeArticle!.publicContentUpdatedAt ?? event.lastSeenAt }));
}

export async function recordOriginalClick(id: string): Promise<boolean> {
  const event = await db.event.findFirst({
    where: { ...publicEventWhere, id },
    select: { id: true, representativeArticle: { select: { sourceId: true } } },
  });
  if (!event?.representativeArticle) return false;
  try {
    await recordPublicEventOriginalClick(event.id, event.representativeArticle.sourceId);
  } catch (error) {
    console.error('[public-interaction] failed to record original click:', error);
  }
  return true;
}
