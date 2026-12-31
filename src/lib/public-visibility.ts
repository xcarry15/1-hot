import { Prisma } from '@prisma/client';

export const PUBLIC_ARTICLE_OVERRIDES = ['auto', 'public'] as const;
const PUBLIC_ARTICLE_OVERRIDES_LIST = [...PUBLIC_ARTICLE_OVERRIDES];

export const publicRepresentativeArticleWhere: Prisma.ArticleWhereInput = {
  aiStatus: 'done',
  clusterStatus: 'clustered',
  publicStatus: 'published',
  publicOverride: { in: PUBLIC_ARTICLE_OVERRIDES_LIST },
  source: { is: { publicEnabled: true, deletedAt: null } },
};

export const publicEventWhere: Prisma.EventWhereInput = {
  status: 'active',
  clusterReviewStatus: 'confirmed',
  publicStatus: 'published',
  representativeArticleId: { not: null },
  representativeArticle: { is: publicRepresentativeArticleWhere },
};

/**
 * 同事件非代表报道没有独立公开页，但在所属 Event 公开时允许作为关联阅读。
 * 仍需排除隐藏/草稿覆盖、已撤回、非公开来源及未完成 AI/聚类的成员。
 */
export const publicSameEventMemberWhere: Prisma.ArticleWhereInput = {
  aiStatus: 'done',
  clusterStatus: 'clustered',
  publicStatus: { in: ['published', 'unpublished'] },
  publicRevokedAt: null,
  publicOverride: { in: PUBLIC_ARTICLE_OVERRIDES_LIST },
  source: { is: { publicEnabled: true, deletedAt: null } },
};

function assertAlias(alias: string): void {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`Invalid SQL alias: ${alias}`);
}

export function publicEventGateSql(alias = 'e'): Prisma.Sql {
  assertAlias(alias);
  const e = Prisma.raw(alias);
  return Prisma.sql`
    ${e}.status = 'active'
    AND ${e}.clusterReviewStatus = 'confirmed'
    AND ${e}.publicStatus = 'published'
    AND ${e}.representativeArticleId IS NOT NULL
  `;
}

export function publicRepresentativeGateSql(articleAlias = 'a', sourceAlias = 's'): Prisma.Sql {
  assertAlias(articleAlias);
  assertAlias(sourceAlias);
  const a = Prisma.raw(articleAlias);
  const s = Prisma.raw(sourceAlias);
  return Prisma.sql`
    ${a}.aiStatus = 'done'
    AND ${a}.clusterStatus = 'clustered'
    AND ${a}.publicStatus = 'published'
    AND ${a}.publicOverride IN ('auto', 'public')
    AND ${s}.publicEnabled = 1
    AND ${s}.deletedAt IS NULL
  `;
}
