/**
 * DiscardedItem 写入助手。
 *
 * 单一职责：把采集/抓取/AI 阶段判定"被丢弃"的文章或抓取项写入
 * `discardedItem` 表。
 *
 * 历史：
 *   - 逻辑原先内联在 `crawler.ts.recordDiscardedItem`；
 *   - B12 抽离后保持语义完全一致：
 *     · 用 (url, reason) 做 upsert，更新最近一次诊断信息
 *     · url 截断 1000、title 截断 500
 *     · detail 为对象时 JSON.stringify，为 falsy 时写空串
 *     · publishedAt 走 parseChineseDate 解析
 *     · 失败仅 console.error，并返回 false 让调用方避免删除原文章
 */
import { db } from '@/lib/db';
import { extractDateFromUrl, parseChineseDate } from '@/lib/date-utils';

export interface DiscardedItemInput {
  sourceId: string;
  title: string;
  url: string;
  reason: string;
  /** JSON 序列化写入 discarded.detail。 */
  detail?: Record<string, unknown>;
  publishedAt?: string;
  /** 可选关联 Article.id。 */
  winnerArticleId?: string;
}

/**
 * upsert (url, reason)；已存在则更新最近一次诊断信息。
 */
export async function recordDiscardedItem(input: DiscardedItemInput): Promise<boolean> {
  try {
    const parsedPublishedAt = input.publishedAt ? parseChineseDate(input.publishedAt) : undefined;
    const publishedAt = parsedPublishedAt ?? parseChineseDate(extractDateFromUrl(input.url) || '');
    const url = input.url.slice(0, 1000);
    const detail = input.detail ? JSON.stringify(input.detail) : '';
    const discardedModel = db.discardedItem as unknown as {
      findUnique?: (args: unknown) => Promise<{ sourceId: string; title: string; winnerArticleId: string | null; detail: string } | null>;
    };
    const existing = typeof discardedModel.findUnique === 'function'
      ? await discardedModel.findUnique({
          where: { url_reason: { url, reason: input.reason } },
          select: { sourceId: true, title: true, winnerArticleId: true, detail: true },
        })
      : null;
    await db.discardedItem.upsert({
      where: { url_reason: { url, reason: input.reason } },
      create: {
        sourceId: input.sourceId,
        title: input.title.slice(0, 500),
        url,
        reason: input.reason,
        detail,
        winnerArticleId: input.winnerArticleId,
        publishedAt,
      },
      // 保留首见来源与标题，不因后续来源覆盖而发生归属漂移。
      update: {
        detail: detail || undefined,
        winnerArticleId: input.winnerArticleId ?? undefined,
        publishedAt,
      },
    });
    const occurrenceModel = (db as unknown as {
      discardedItemOccurrence?: { create(args: unknown): Promise<unknown> };
    }).discardedItemOccurrence;
    if (occurrenceModel?.create && (!existing
      || existing.sourceId !== input.sourceId
      || existing.title !== input.title.slice(0, 500)
      || existing.detail !== detail
      || existing.winnerArticleId !== (input.winnerArticleId ?? null))) {
      await occurrenceModel.create({
        data: {
          sourceId: input.sourceId,
          title: input.title.slice(0, 500),
          url,
          reason: input.reason,
          detail,
          winnerArticleId: input.winnerArticleId,
          publishedAt,
        },
      }).catch((error: unknown) => console.error('[recordDiscardedItem] occurrence failed:', error));
    }
    return true;
  } catch (err) {
    // 审计写入失败时不能继续删除 Article，否则会造成不可恢复的数据丢失。
    console.error('[recordDiscardedItem] failed:', err);
    return false;
  }
}
