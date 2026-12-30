import { db } from '@/lib/db';
import { buildSiteValueUpdateFromArticle } from '@/lib/site-selection/persist';
import { parseArticleAiSnapshot } from '@/lib/article-calibration';
import {
  buildCanonicalEventKey,
  capEventIdentityConfidence,
  isCompleteEventIdentity,
  normalizeEventIdentity,
  parseEventSubjects,
} from '@/contracts/event-identity';

/**
 * 人工恢复入口：用最近一次 AI snapshot 重建有效事件身份投影。
 * snapshot 只代表最近证据，不承诺完整历史；恢复后仍要求重新经过聚类。
 */
export async function restoreArticleIdentityFromSnapshot(articleId: string, actor = 'admin'): Promise<boolean> {
  const article = await db.article.findUnique({
    where: { id: articleId },
    select: {
      id: true, title: true, cleanContent: true, aiSnapshot: true, eventKeyConfidence: true,
      brand: true, summary: true, category: true, keyPoints: true,
      aiConfidence: true, contentScore: true, eventScore: true, relevance: true, isAd: true, adProbability: true,
    },
  });
  if (!article) return false;
  const snapshot = parseArticleAiSnapshot(article.aiSnapshot);
  const subjects = typeof snapshot.eventSubjects === 'string' ? parseEventSubjects(snapshot.eventSubjects) : [];
  const identity = normalizeEventIdentity({
    subjects,
    action: typeof snapshot.eventAction === 'string' ? snapshot.eventAction : '',
    object: typeof snapshot.eventObject === 'string' ? snapshot.eventObject : '',
  });
  if (!isCompleteEventIdentity(identity)) return false;
  const confidence = capEventIdentityConfidence(
    identity,
    typeof snapshot.eventKeyConfidence === 'number'
      ? snapshot.eventKeyConfidence
      : article.eventKeyConfidence ?? 0,
  );
  const siteValueFields = buildSiteValueUpdateFromArticle({
    title: article.title ?? '',
    cleanContent: article.cleanContent ?? '',
    brand: article.brand,
    eventSubjects: JSON.stringify(identity.subjects),
    eventAction: identity.action,
    eventObject: identity.object,
    summary: article.summary,
    keyPoints: article.keyPoints,
    category: article.category,
    aiConfidence: article.aiConfidence,
    contentScore: article.contentScore,
    eventScore: article.eventScore,
    relevance: article.relevance,
    isAd: article.isAd,
    adProbability: article.adProbability,
  });
  await db.$transaction(async (tx) => {
    await tx.article.update({
      where: { id: articleId },
      data: {
        ...siteValueFields,
        eventSubjects: JSON.stringify(identity.subjects),
        eventAction: identity.action,
        eventObject: identity.object,
        eventKey: buildCanonicalEventKey(identity),
        eventKeyConfidence: confidence,
        aiStatus: 'done',
        aiError: null,
        skipReason: null,
        skipCode: '',
        eventId: null,
        clusterStatus: 'pending',
        clusteredAt: null,
        clusterError: null,
        clusterRetryCount: 0,
        nextClusterRetryAt: null,
        lowConfidenceReviewStatus: 'pending',
        lowConfidenceReviewedAt: null,
        lowConfidenceReviewedBy: '',
        technicalIgnoredAt: null,
        technicalIgnoredStages: '',
      },
    });
    const audit = (tx as unknown as { articleReviewAudit?: { create(args: unknown): Promise<unknown> } }).articleReviewAudit;
    await audit?.create({
      data: {
        articleId,
        kind: 'identity',
        action: 'restore_from_snapshot',
        actor,
        detail: JSON.stringify({ eventKey: buildCanonicalEventKey(identity) }),
      },
    });
  });
  return true;
}
