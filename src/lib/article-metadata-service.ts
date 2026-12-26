import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { invalidatePublicArticleCache } from '@/lib/public-article-cache';
import { refreshEventPublicPublication, refreshPublicPublication } from '@/lib/public-publication-service';
import { recalculateEventsInTransaction } from '@/lib/event/event-recalculation-service';

export interface ArticlePublicationMetadataInput {
  title?: string;
  publishedAt?: Date | null;
}

/**
 * 文章发布时间/标题的统一校正事务入口：
 * 更新文章后重算所属 Event 的首末时间与代表选择，并复用公开刷新投影。
 * 非代表文章日期变化也会影响 Event firstSeenAt/lastSeenAt。
 */
export async function updateArticlePublicationMetadata(
  articleId: string,
  data: ArticlePublicationMetadataInput,
  options: { eventId?: string | null; client?: Prisma.TransactionClient; refreshProjection?: boolean; contentChanged?: boolean } = {},
): Promise<void> {
  const updateData: Prisma.ArticleUpdateInput = {
    ...(data.title !== undefined ? { title: data.title } : {}),
    ...(data.publishedAt !== undefined ? { publishedAt: data.publishedAt } : {}),
  };

  const apply = async (client: Prisma.TransactionClient | typeof db) => {
    let eventId = options.eventId;
    if (eventId === undefined) {
      const current = await client.article.findUnique({ where: { id: articleId }, select: { eventId: true } });
      eventId = current?.eventId ?? null;
    }
    await client.article.update({ where: { id: articleId }, data: updateData });
    if (eventId) {
      await recalculateEventsInTransaction(client as Prisma.TransactionClient, [eventId]);
      await refreshEventPublicPublication(eventId, client as Prisma.TransactionClient);
    }
    if (eventId || options.refreshProjection) {
      await refreshPublicPublication(articleId, client as Prisma.TransactionClient, {
        contentChanged: options.contentChanged ?? data.title !== undefined,
      });
    }
  };

  if (options.client) {
    await apply(options.client);
    return;
  }
  const eventId = options.eventId === undefined ? undefined : options.eventId;
  if (eventId === null && !options.refreshProjection) {
    await apply(db);
    return;
  }
  await db.$transaction(async (tx) => {
    await apply(tx);
  }, { maxWait: 10_000, timeout: 10_000 });
  invalidatePublicArticleCache();
}
