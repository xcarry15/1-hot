import { db } from '@/lib/db';

/**
 * 记录同一 URL 被其他来源发现的必要事实，不覆盖 Article 的规范归属来源。
 * 历史已缺失的发现来源无法还原，按未知历史处理。
 */
export async function recordArticleDiscovery(articleId: string, sourceId: string): Promise<void> {
  const model = (db as unknown as {
    articleDiscovery?: {
      upsert(args: unknown): Promise<unknown>;
    };
  }).articleDiscovery;
  if (!model?.upsert) return;
  const now = new Date();
  try {
    await model.upsert({
      where: { articleId_sourceId: { articleId, sourceId } },
      create: { articleId, sourceId, firstSeenAt: now, lastSeenAt: now },
      update: { lastSeenAt: now },
    });
  } catch (error) {
    console.error('[article-discovery] failed to record discovery:', error);
  }
}
