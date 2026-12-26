import { db } from '@/lib/db';
import { recordFeishuEventOriginalClick } from '@/lib/public-view-service';
import { isHttpUrl } from '@/lib/url-utils';
import type { FeishuLinkContext } from '@/lib/push/feishu-original-link';

export async function resolveFeishuOriginal(articleId: string, countClick: boolean): Promise<string | null> {
  const article = await db.article.findUnique({
    where: { id: articleId },
    select: { url: true, eventId: true, sourceId: true },
  });
  if (!article || !isHttpUrl(article.url)) return null;
  if (countClick && article.eventId) {
    try {
      await recordFeishuEventOriginalClick(article.eventId, article.sourceId);
    } catch {
      console.warn('[feishu-original] Failed to record original article click');
    }
  }
  return new URL(article.url).href;
}

/** v2 链接按发送时固化的事件/来源/URL 归属，文章后续变化不回写历史。 */
export async function resolveFeishuOriginalContext(
  context: FeishuLinkContext,
  countClick: boolean,
): Promise<string | null> {
  if (context.version === 2 && context.url && isHttpUrl(context.url)) {
    if (countClick && context.eventId) {
      try {
        await recordFeishuEventOriginalClick(context.eventId, context.sourceId ?? '');
      } catch {
        console.warn('[feishu-original] Failed to record original article click');
      }
    }
    return new URL(context.url).href;
  }
  return resolveFeishuOriginal(context.articleId, countClick);
}
