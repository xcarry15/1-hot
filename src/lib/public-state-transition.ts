/**
 * Event/Article 公开状态的唯一幂等迁移规则。
 *
 * Event.publicStatus 是公开真相：
 * - unpublished：从未公开；
 * - published：当前公开；
 * - revoked：曾经公开、现已撤回，撤回时间一旦写入不再覆盖。
 * 重复评估、无代表刷新、空事件归档都必须保持同一结果。
 */
export type PublicLifecycleStatus = 'unpublished' | 'published' | 'revoked';

export interface PublicLifecycleSlice {
  publicStatus: string;
  publicPublishedAt: Date | null;
  publicRevokedAt: Date | null;
}

export interface PublicLifecycleTransition {
  status: PublicLifecycleStatus;
  publishedAt: Date | null;
  revokedAt: Date | null;
}

export function transitionPublicLifecycle(
  current: PublicLifecycleSlice,
  eligible: boolean,
  now: Date,
): PublicLifecycleTransition {
  if (eligible) {
    return {
      status: 'published',
      publishedAt: current.publicPublishedAt ?? now,
      revokedAt: null,
    };
  }
  const wasPublished = current.publicStatus === 'published';
  const wasRevoked = current.publicStatus === 'revoked';
  const everPublished = wasPublished || wasRevoked || current.publicPublishedAt !== null;
  if (wasRevoked || everPublished) {
    return {
      status: 'revoked',
      publishedAt: current.publicPublishedAt ?? now,
      revokedAt: current.publicRevokedAt ?? now,
    };
  }
  return { status: 'unpublished', publishedAt: null, revokedAt: null };
}

/** Event 当前事实投影到代表文章的最小字段。 */
export function projectEventLifecycleToArticle(
  eventTransition: PublicLifecycleTransition,
  article: { publicPublishedAt: Date | null },
  now: Date,
): PublicLifecycleTransition {
  if (eventTransition.status === 'published') {
    return {
      status: 'published',
      publishedAt: article.publicPublishedAt ?? eventTransition.publishedAt ?? now,
      revokedAt: null,
    };
  }
  if (eventTransition.status === 'revoked') {
    return {
      status: 'revoked',
      publishedAt: article.publicPublishedAt ?? eventTransition.publishedAt,
      revokedAt: eventTransition.revokedAt,
    };
  }
  return { status: 'unpublished', publishedAt: null, revokedAt: null };
}

export const UNPUBLISHED_PROJECTION: PublicLifecycleTransition = {
  status: 'unpublished',
  publishedAt: null,
  revokedAt: null,
};
