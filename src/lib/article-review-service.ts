import { db } from '@/lib/db';
import { isLowAnalysisConfidence, type LowConfidenceReviewStatus } from '@/contracts/ai-confidence';

export type LowConfidenceAction = 'confirm' | 'ignore';

/**
 * 低置信分析的人工处置：与 04 聚类复核完全独立，不修改 aiConfidence。
 * 确认/忽略仅在原始 AI 结果仍为低置信时有效；AI 重跑会重置为 pending。
 */
export async function setLowConfidenceDisposition(
  articleId: string,
  action: LowConfidenceAction,
  actor = 'admin',
): Promise<boolean> {
  const nextStatus: LowConfidenceReviewStatus = action === 'confirm' ? 'confirmed' : 'ignored';
  const article = await db.article.findUnique({
    where: { id: articleId },
    select: { id: true, aiStatus: true, aiConfidence: true, lowConfidenceReviewStatus: true },
  });
  if (!article || !isLowAnalysisConfidence(article)) return false;
  if (article.lowConfidenceReviewStatus === nextStatus) return true;
  if (article.lowConfidenceReviewStatus && article.lowConfidenceReviewStatus !== 'pending') return false;
  const now = new Date();
  await db.$transaction(async (tx) => {
    await tx.article.update({
      where: { id: articleId },
      data: {
        lowConfidenceReviewStatus: nextStatus,
        lowConfidenceReviewedAt: now,
        lowConfidenceReviewedBy: actor,
      },
    });
    await tx.articleReviewAudit.create({
      data: {
        articleId,
        kind: 'low_confidence',
        action: action === 'confirm' ? 'confirm' : 'ignore',
        actor,
        detail: JSON.stringify({ aiConfidence: article.aiConfidence }),
      },
    });
  });
  return true;
}

export async function listArticleReviewAudits(articleId: string) {
  return db.articleReviewAudit.findMany({
    where: { articleId },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
}
