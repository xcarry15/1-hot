import { Prisma } from '@prisma/client';
import {
  EVENT_CLUSTER_MAX_CANDIDATES,
  EVENT_CLUSTER_MAX_MEMBER_ARTICLES,
  EVENT_CLUSTER_CONTENT_RECALL_CANDIDATES,
  EVENT_CLUSTER_FOLLOW_UP_DAYS,
  EVENT_CLUSTER_MAX_RETRIES,
  EVENT_CLUSTER_RULE_VERSION,
  EVENT_CLUSTER_WINDOW_DAYS,
  hasLiteralContentOverlap,
  isMultiTopicTitle,
  normalizeDuplicateTitle,
  titleEditSimilarity,
} from '@/contracts/event-clustering';
import { parseEventSubjects } from '@/contracts/event-identity';
import { db } from '@/lib/db';
import { invalidatePublicArticleCache } from '@/lib/public-article-cache';
import { refreshEventPublicPublication } from '@/lib/public-publication-service';
import { recalculateEvent } from '@/lib/event/event-recalculation-service';
import { markEventDirty, repairAttachedClusterArticle } from '@/lib/event/event-consistency-service';
import { recentPushLineageWhere } from '@/lib/event/event-lineage-query';
import { assertNotAborted } from '@/lib/worker-stop';
import {
  articleDate,
  bestPairEvidenceForCandidate,
  buildRuleCandidateAuditEvidence,
  candidateArticleSelect,
  isStrongPushedDuplicate,
  isReviewWorthyCandidate,
  type Candidate,
  type PairEvidence,
  type RuleCandidateAudit,
  pairDecisionRank,
} from '@/lib/event/event-cluster-evidence';
export {
  buildRuleCandidateAuditEvidence,
  hasDuplicateReportEvidence,
  isNearExactReprint,
  isReviewWorthyCandidate,
  isStrongEventKeyDuplicate,
  type RuleCandidateAudit,
} from '@/lib/event/event-cluster-evidence';

type ClusterClient = Prisma.TransactionClient;

const eventCandidateSelect = {
  id: true,
  representativeArticleId: true,
  clusterReviewStatus: true,
  representativeArticle: { select: candidateArticleSelect },
  articles: {
    where: { clusterStatus: { in: ['clustered', 'needs_review'] }, aiStatus: 'done' },
    orderBy: { createdAt: 'desc' },
    take: EVENT_CLUSTER_MAX_MEMBER_ARTICLES,
    select: candidateArticleSelect,
  },
} satisfies Prisma.EventSelect;

async function loadCandidateRows(
  article: { id: string; eventKey: string; contentHash: string; title: string; publishedAt: Date | null; createdAt: Date },
  baseWhere: Prisma.EventWhereInput,
) {
  // 规范化标题不能通过 SQLite 的原始 title 等值查询召回。分页只读取标题和 ID，
  // 先筛选再加载正文，避免近期文章超过候选窗口时漏掉非代表转载。
  const center = articleDate(article).getTime();
  const start = new Date(center - EVENT_CLUSTER_FOLLOW_UP_DAYS * 86_400_000);
  const end = new Date(center + EVENT_CLUSTER_FOLLOW_UP_DAYS * 86_400_000);
  const normalized = normalizeDuplicateTitle(article.title);
  const matchedIds: string[] = [];
  const toDate = (value: Date | number | string): Date => new Date(value instanceof Date ? value.getTime() : value);
  if (normalized) {
    // 时间窗标题扫描拆成两个互斥的有界 range，避免 SQLite 对 OR + ORDER BY
    // 选择 SCAN USING INDEX；NULL publishedAt 排序在前，先分页 null 组再分页非空组，
    // 两组都使用 (publishedAt, createdAt, id) 索引的 SEARCH + 明确 keyset 边界。
    // 最终 Event 资格仍由下方带完整 baseWhere 的 Event 查询裁定，不扩大或截断结果。
    let nullCursor: { createdAt: Date; id: string } | null = null;
    while (true) {
      const cursorSql = nullCursor
        ? Prisma.sql`AND (
            articles.createdAt > ${nullCursor.createdAt.getTime()}
            OR (articles.createdAt = ${nullCursor.createdAt.getTime()} AND articles.id > ${nullCursor.id})
          )`
        : Prisma.empty;
      const rawPage: Array<{ id: string; title: string; createdAt: Date | number | string }> = await db.$queryRaw`
        SELECT articles.id, articles.title, articles.createdAt
        FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx
        WHERE articles.id <> ${article.id}
          AND articles.aiStatus = 'done'
          AND articles.clusterStatus IN ('clustered', 'needs_review')
          AND articles.eventId IS NOT NULL
          AND articles.publishedAt IS NULL
          AND articles.createdAt >= ${start.getTime()}
          AND articles.createdAt <= ${end.getTime()}
          ${cursorSql}
        ORDER BY articles.createdAt ASC, articles.id ASC
        LIMIT 500
      `;
      for (const row of rawPage) {
        const other = normalizeDuplicateTitle(row.title);
        if (other && (other === normalized || (normalized.length >= 8 && other.length >= 8 && titleEditSimilarity(normalized, other) >= 0.8))) {
          matchedIds.push(row.id);
        }
      }
      if (rawPage.length < 500) break;
      const last = rawPage[rawPage.length - 1];
      nullCursor = { createdAt: toDate(last.createdAt), id: last.id };
    }

    let timeCursor: { publishedAt: Date; createdAt: Date; id: string } | null = null;
    while (true) {
      const cursorSql = timeCursor
        ? Prisma.sql`AND (
            articles.publishedAt > ${timeCursor.publishedAt.getTime()}
            OR (
              articles.publishedAt = ${timeCursor.publishedAt.getTime()}
              AND (
                articles.createdAt > ${timeCursor.createdAt.getTime()}
                OR (articles.createdAt = ${timeCursor.createdAt.getTime()} AND articles.id > ${timeCursor.id})
              )
            )
          )`
        : Prisma.empty;
      const rawPage: Array<{
        id: string; title: string; publishedAt: Date | number | string; createdAt: Date | number | string;
      }> = await db.$queryRaw`
        SELECT articles.id, articles.title, articles.publishedAt, articles.createdAt
        FROM articles INDEXED BY articles_publishedAt_createdAt_id_idx
        WHERE articles.id <> ${article.id}
          AND articles.aiStatus = 'done'
          AND articles.clusterStatus IN ('clustered', 'needs_review')
          AND articles.eventId IS NOT NULL
          AND articles.publishedAt IS NOT NULL
          AND articles.publishedAt >= ${start.getTime()}
          AND articles.publishedAt <= ${end.getTime()}
          ${cursorSql}
        ORDER BY articles.publishedAt ASC, articles.createdAt ASC, articles.id ASC
        LIMIT 500
      `;
      for (const row of rawPage) {
        const other = normalizeDuplicateTitle(row.title);
        if (other && (other === normalized || (normalized.length >= 8 && other.length >= 8 && titleEditSimilarity(normalized, other) >= 0.8))) {
          matchedIds.push(row.id);
        }
      }
      if (rawPage.length < 500) break;
      const last = rawPage[rawPage.length - 1];
      timeCursor = {
        publishedAt: toDate(last.publishedAt),
        createdAt: toDate(last.createdAt),
        id: last.id,
      };
    }
    // 旧实现按 id ASC 分页并收集匹配；这里按二进制 id 排序还原原匹配次序与结果。
    matchedIds.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  }
  const matches: Prisma.ArticleWhereInput[] = [
    ...(article.contentHash ? [{ contentHash: article.contentHash }] : []),
    ...(article.eventKey ? [{ eventKey: article.eventKey }] : []),
    { title: article.title },
  ];
  // 分别召回同稿、同身份、同标题成员。宽泛 key 命中不能挤掉旧成员的同稿强证据。
  const groups = await Promise.all([
    ...(matchedIds.length ? [db.event.findMany({
      where: { ...baseWhere, articles: { some: { id: { in: matchedIds } } } },
      select: { ...eventCandidateSelect, articles: { ...eventCandidateSelect.articles, where: { id: { in: matchedIds } }, take: matchedIds.length } },
    })] : []),
    ...matches.map((match) => {
      const where = { ...eventCandidateSelect.articles.where, ...match };
      return db.event.findMany({
        where: { ...baseWhere, articles: { some: where } },
        select: {
          ...eventCandidateSelect,
          articles: { ...eventCandidateSelect.articles, where },
        },
        orderBy: { lastSeenAt: 'desc' },
        take: EVENT_CLUSTER_CONTENT_RECALL_CANDIDATES,
      });
    }),
    db.event.findMany({
      where: baseWhere,
      select: eventCandidateSelect,
      orderBy: { lastSeenAt: 'desc' },
      take: EVENT_CLUSTER_CONTENT_RECALL_CANDIDATES,
    }),
  ]);
  return uniqueCandidateRows(...groups);
}

export async function resolveRecentPushedEventIds(
  cutoff: Date,
  excludeEventId: string,
): Promise<string[]> {
  // 单语句递归 CTE 与 recentPushLineageWhere(cutoff, depth=3) 等价：
  // seed 为自身 pushedAt 近期或近期成功投递，再沿 mergedIntoId 向上展开最多 3 层祖先。
  // 不吞数据库异常：查询失败必须上抛，让外层任务失败并重试，避免跳过防重检查。
  // INDEXED BY 固定近期范围索引，避免无 ANALYZE 或统计失真时扫描全部历史。
  const cutoffMs = cutoff.getTime();
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE
      seeds(id) AS (
        SELECT e.id FROM events e INDEXED BY events_pushedAt_nextPushRetryAt_idx
        WHERE e.pushedAt IS NOT NULL AND e.pushedAt >= ${cutoffMs}
        UNION
        SELECT d.eventId FROM push_deliveries d INDEXED BY push_deliveries_succeeded_sentAt_idx
        WHERE d.status = 'succeeded' AND d.sentAt IS NOT NULL AND d.sentAt >= ${cutoffMs}
      ),
      lineage(id, depth) AS (
        SELECT id, 0 FROM seeds
        UNION
        SELECT e.mergedIntoId, l.depth + 1
        FROM lineage l
        JOIN events e ON e.id = l.id
        WHERE l.depth < 3 AND e.mergedIntoId IS NOT NULL
      )
    SELECT DISTINCT id FROM lineage
    WHERE id IS NOT NULL AND id <> ${excludeEventId}
  `;
  return rows.map((row) => row.id);
}
export async function findRecentPushedEventDuplicate(articleId: string, eventId: string): Promise<{
  eventId: string;
  evidence: PairEvidence;
} | null> {
  const article = await db.article.findUnique({
    where: { id: articleId },
    select: {
      id: true,
      title: true,
      cleanContent: true,
      contentHash: true,
      eventSubjects: true,
      eventAction: true,
      eventObject: true,
      eventKey: true,
      eventKeyConfidence: true,
      publishedAt: true,
      createdAt: true,
    },
  });
  if (!article || !article.createdAt) return null;
  const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  const recentCandidateIds = await resolveRecentPushedEventIds(cutoff, eventId);
  if (recentCandidateIds.length === 0) return null;
  const baseWhere = {
    id: { not: eventId, in: recentCandidateIds },
    status: 'active',
    // 覆盖 active Event 自身及合并血缘（有界 3 层）；只认明确离开窗口内的成功投递/历史 pushedAt。
    ...recentPushLineageWhere(cutoff),
  } satisfies Prisma.EventWhereInput;
  const rows = await loadCandidateRows(article, baseWhere);
  const matches = rows
    .map(({ representativeArticle, articles, ...event }) => {
      const candidate: Candidate = {
        ...event,
        articles: [
          ...(representativeArticle ? [representativeArticle] : []),
          ...articles,
        ].filter((member, index, all) => all.findIndex((item) => item.id === member.id) === index),
      };
      const best = bestPairEvidenceForCandidate(article, candidate);
      return best ? { eventId: event.id, evidence: best } : null;
    })
    .filter((match): match is { eventId: string; evidence: PairEvidence } =>
      match !== null && isStrongPushedDuplicate(match.evidence))
    .sort((left, right) => {
      const score = (e: PairEvidence) => Number(e.fingerprintMatch) * 10
        + Number(e.eventKeyMatch) * 8
        + e.identityScore * 6
        + Math.max(e.charContentOverlap, e.tokenContentOverlap) * 3
        + e.titleOverlap * 2;
      return score(right.evidence) - score(left.evidence);
    });
  return matches[0] ?? null;
}

function uniqueCandidateRows<T extends { id: string; articles: Candidate['articles'] }>(...groups: readonly T[][]): T[] {
  const byId = new Map<string, T>();
  for (const row of groups.flat()) {
    const previous = byId.get(row.id);
    if (!previous) {
      byId.set(row.id, row);
      continue;
    }
    // 精确命中成员与近期成员各有一个有界窗口；合并 Event 时不能丢掉其中一组证据。
    const articles = new Map([...previous.articles, ...row.articles].map((member) => [member.id, member]));
    byId.set(row.id, { ...previous, articles: [...articles.values()] });
  }
  return [...byId.values()];
}

/**
 * Event 成员归属、代表文章和计数属于同一份事实，必须一并提交。
 * 公开快照是派生缓存，失败时记录脏 Event 后异步修复，不再把已提交的聚类误标为失败。
 */
async function commitClusterMutation(mutate: (tx: ClusterClient) => Promise<string>): Promise<string> {
  const eventId = await db.$transaction(async (tx) => {
    const changedEventId = await mutate(tx);
    await recalculateEvent(tx, changedEventId);
    return changedEventId;
  });
  try {
    await refreshEventPublicPublication(eventId);
    invalidatePublicArticleCache();
  } catch (error) {
    console.error(`[event-clustering] public snapshot refresh deferred event=${eventId}:`, error);
    try {
      await markEventDirty(eventId, `public-snapshot-refresh: ${error instanceof Error ? error.message : String(error)}`);
    } catch (dirtyError) {
      console.error(`[event-clustering] failed to record dirty Event=${eventId}:`, dirtyError);
    }
  }
  return eventId;
}

async function createEventForArticle(
  client: ClusterClient,
  article: { id: string; title: string; publishedAt: Date | null; createdAt: Date; eventKey: string },
  input: { action: 'create' | 'fallback_create'; decisionSource: 'rule' | 'ai'; confidence: number | null; evidence: object; needsReview?: boolean; candidateEventId?: string; matchedMemberArticleId?: string },
): Promise<string> {
  const seenAt = articleDate(article);
  const event = await client.event.create({
    data: {
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
      articleCount: 1,
      clusterReviewStatus: input.needsReview ? 'pending' : 'confirmed',
      representativeArticleId: null,
    },
    select: { id: true },
  });
  await client.article.update({
    where: { id: article.id },
    data: {
      eventId: event.id,
      clusterStatus: input.needsReview ? 'needs_review' : 'clustered',
      clusteredAt: new Date(),
      clusterError: null,
      clusterRetryCount: 0,
      nextClusterRetryAt: null,
      skipReason: null,
    },
  });
  await client.eventClusterAudit.create({
    data: {
      articleId: article.id,
      assignedEventId: event.id,
      candidateEventId: input.candidateEventId,
      actor: 'system',
      action: input.action,
      decisionSource: input.decisionSource,
      confidence: input.confidence,
      evidence: JSON.stringify({
        ruleVersion: EVENT_CLUSTER_RULE_VERSION,
        matchedMemberArticleId: input.matchedMemberArticleId,
        ...input.evidence,
      }),
    },
  });
  return event.id;
}

async function attachArticle(
  client: ClusterClient,
  article: { id: string; publishedAt: Date | null; createdAt: Date },
  candidate: Candidate,
  pair: PairEvidence,
  decisionSource: 'exact' | 'rule',
  confidence: number | null,
): Promise<string> {
  const seenAt = articleDate(article);
  const currentEvent = await client.event.findUnique({
    where: { id: candidate.id },
    select: { firstSeenAt: true, lastSeenAt: true },
  });
  if (!currentEvent) throw new Error('候选事件不存在');
  const clusterReviewStatus = candidate.clusterReviewStatus === 'pending' ? 'pending' : 'confirmed';
  await client.article.update({
    where: { id: article.id },
    data: {
      eventId: candidate.id,
      clusterStatus: clusterReviewStatus === 'pending' ? 'needs_review' : 'clustered',
      clusteredAt: new Date(),
      clusterError: null,
      clusterRetryCount: 0,
      nextClusterRetryAt: null,
      skipReason: null,
    },
  });
  await client.event.update({
    where: { id: candidate.id },
    data: {
      articleCount: { increment: 1 },
      clusterReviewStatus,
      firstSeenAt: seenAt < currentEvent.firstSeenAt ? seenAt : currentEvent.firstSeenAt,
      lastSeenAt: seenAt > currentEvent.lastSeenAt ? seenAt : currentEvent.lastSeenAt,
    },
  });
  await client.eventClusterAudit.create({
    data: {
      articleId: article.id,
      assignedEventId: candidate.id,
      candidateEventId: candidate.id,
      actor: 'system',
      action: 'attach',
      decisionSource,
      confidence,
      evidence: JSON.stringify({
        ruleVersion: EVENT_CLUSTER_RULE_VERSION,
        matchedMemberArticleId: pair.matchedMemberArticleId,
        decision: pair.decision,
        pair,
      }),
    },
  });
  return candidate.id;
}

export async function clusterArticle(articleId: string, signal?: AbortSignal): Promise<{ eventId: string; action: string }> {
  assertNotAborted(signal);
  const article = await db.article.findUnique({
    where: { id: articleId },
    select: {
      id: true,
      title: true,
      cleanContent: true,
      contentHash: true,
      eventSubjects: true,
      eventAction: true,
      eventObject: true,
      eventKey: true,
      eventKeyConfidence: true,
      publishedAt: true,
      createdAt: true,
      clusterStatus: true,
      aiStatus: true,
    },
  });
  if (!article) throw new Error('文章不存在');
  if (article.aiStatus !== 'done') throw new Error('文章尚未完成 AI 分析');
  if (article.clusterStatus === 'clustered' || article.clusterStatus === 'needs_review') {
    const current = await db.article.findUnique({ where: { id: article.id }, select: { eventId: true } });
    if (current?.eventId) return { eventId: current.eventId, action: 'existing' };
  }

  const multiTopic = isMultiTopicTitle(article.title);
  const referenceAt = articleDate(article);
  const windowMs = EVENT_CLUSTER_FOLLOW_UP_DAYS * 24 * 60 * 60 * 1000;
  const windowStart = new Date(referenceAt.getTime() - windowMs);
  const windowEnd = new Date(referenceAt.getTime() + windowMs);
  const candidateBaseWhere = {
      status: 'active',
      firstSeenAt: { lte: windowEnd },
      lastSeenAt: { gte: windowStart },
      articles: { some: {
        clusterStatus: { in: ['clustered', 'needs_review'] },
        aiStatus: 'done',
      } },
  } satisfies Prisma.EventWhereInput;
  const candidateRows = await loadCandidateRows(article, candidateBaseWhere);
  assertNotAborted(signal);
  const candidates: Candidate[] = candidateRows.map(({ representativeArticle, articles, ...candidate }) => ({
    ...candidate,
    articles: [
      ...(representativeArticle ? [representativeArticle] : []),
      ...articles,
    ].filter((member, index, all) => all.findIndex((item) => item.id === member.id) === index),
  }));

  // P0-2: 每个候选 Event 只保留一个最佳成员证据
  const bestEvidenceByEvent = new Map<string, PairEvidence>();
  for (const candidate of candidates) {
    const best = bestPairEvidenceForCandidate(article, candidate, false);
    if (best) bestEvidenceByEvent.set(candidate.id, best);
  }

  // Content recall: sort by composite score
  const recalled = candidates
    .filter((candidate) => bestEvidenceByEvent.has(candidate.id))
    .map((candidate) => {
      const evidence = bestEvidenceByEvent.get(candidate.id)!;
      return {
        candidate,
        evidence,
        contentHint: candidate.articles.some((member) => hasLiteralContentOverlap(article.cleanContent, member.cleanContent)),
      };
    })
    .sort((left, right) => {
      const decision = pairDecisionRank(right.evidence) - pairDecisionRank(left.evidence);
      if (decision !== 0) return decision;
      const score = (e: PairEvidence) => Number(e.fingerprintMatch) * 5
        + Number(e.exactTitle) * 4
        + Number(e.eventKeyMatch) * 8
        + e.identityScore * 6
        + e.subjectSimilarity * 2
        + e.titleOverlap * 1.5
        + Math.min(e.sharedAnchors.length, 3)
        - Number(e.phaseConflict) * 3
        - Number(e.identityConflict) * 5
        - Math.min(e.daysApart, EVENT_CLUSTER_WINDOW_DAYS) / EVENT_CLUSTER_WINDOW_DAYS;
      return Number(right.contentHint) * 4 + score(right.evidence)
        - (Number(left.contentHint) * 4 + score(left.evidence));
    })
    .slice(0, EVENT_CLUSTER_CONTENT_RECALL_CANDIDATES);

  // Full ranking with content
  const ranked = recalled
    .map(({ candidate }) => {
      const evidence = bestPairEvidenceForCandidate(article, candidate);
      return evidence ? { candidate, evidence } : null;
    })
    .filter((item): item is { candidate: Candidate; evidence: PairEvidence } => item !== null)
    .sort((left, right) => {
      const decision = pairDecisionRank(right.evidence) - pairDecisionRank(left.evidence);
      if (decision !== 0) return decision;
      const score = (e: PairEvidence) => Number(e.fingerprintMatch) * 5
        + Number(e.exactTitle) * 4
        + Number(e.eventKeyMatch) * 8
        + e.identityScore * 6
        + Math.max(e.charContentOverlap, e.tokenContentOverlap) * 3
        + Math.max(e.charContentJaccard, e.tokenContentJaccard) * 2
        + e.titleOverlap
        - Number(e.phaseConflict) * 3
        - Number(e.identityConflict) * 5;
      return score(right.evidence) - score(left.evidence);
    })
    .slice(0, EVENT_CLUSTER_MAX_CANDIDATES);

  // P0-2: 每位候选使用其最佳成员证据的决策
  const exact = ranked.find(({ evidence }) => evidence.decision === 'exact' && (!multiTopic || evidence.exactTitle));
  if (exact) {
    assertNotAborted(signal);
    const eventId = await commitClusterMutation((tx) => attachArticle(tx, article, exact.candidate, exact.evidence, 'exact', null));
    return { eventId, action: 'attach' };
  }

  if (multiTopic) {
    const eventId = await commitClusterMutation((tx) => createEventForArticle(tx, article, {
      action: 'create', decisionSource: 'rule', confidence: null,
      evidence: { eventKey: article.eventKey, multiTopic, standalone: true,
        reason: '多事件标题没有同标题转载，保持独立事件', ...buildRuleCandidateAuditEvidence([], null) },
    }));
    return { eventId, action: 'create' };
  }

  const strong = ranked.find(({ evidence }) => evidence.decision === 'strong');
  if (strong) {
    assertNotAborted(signal);
    const eventId = await commitClusterMutation((tx) => attachArticle(tx, article, strong.candidate, strong.evidence, 'rule', null));
    return { eventId, action: 'attach' };
  }

  // 事件候选只使用主分析已提取的身份和本地证据。无法安全确认独立事件时
  // 必须进入待复核，避免候选关系被 confirmed Event 吞掉后直接公开或推送。
  const nearbyCandidates: RuleCandidateAudit[] = ranked
    .filter(({ evidence }) => isReviewWorthyCandidate(evidence))
    .map(({ candidate, evidence }) => ({
      candidateEventId: candidate.id,
      matchedMemberArticleId: evidence.matchedMemberArticleId,
      ruleEvidence: evidence as unknown as Record<string, unknown>,
    }));
  assertNotAborted(signal);
  const eventId = await commitClusterMutation((tx) => createEventForArticle(tx, article, {
    action: 'create',
    decisionSource: 'rule',
    confidence: null,
    evidence: {
      eventKey: article.eventKey,
      eventKeyConfidence: article.eventKeyConfidence,
      eventIdentity: {
        subjects: parseEventSubjects(article.eventSubjects),
        action: article.eventAction,
        object: article.eventObject,
      },
      reason: nearbyCandidates.length > 0
        ? '存在无法自动确认的相近候选，进入待复核并阻断公开/推送'
        : '未发现可自动归并的候选事件',
      ...buildRuleCandidateAuditEvidence(nearbyCandidates, null),
    },
    needsReview: nearbyCandidates.length > 0,
    candidateEventId: nearbyCandidates[0]?.candidateEventId,
  }));
  return { eventId, action: 'create' };
}

export async function markClusterFailure(articleId: string, error: unknown): Promise<void> {
  const current = await db.article.findUnique({
    where: { id: articleId },
    select: { clusterRetryCount: true, eventId: true },
  });
  if (!current) return;
  // 防御旧版本“事务后重算失败”留下的半完成状态：有 Event 归属就先收敛，
  // 绝不能把它写成 eventId 非空的 failed，从而永久跳过恢复队列。
  if (current.eventId && await repairAttachedClusterArticle(articleId)) return;
  const retryCount = current.clusterRetryCount + 1;
  const exhausted = retryCount >= EVENT_CLUSTER_MAX_RETRIES;
  const retryDelay = Math.min(2 ** retryCount, 360) * 60_000;
  await db.article.update({
    where: { id: articleId },
    data: {
      clusterStatus: 'failed',
      clusterError: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
      clusterRetryCount: retryCount,
      nextClusterRetryAt: exhausted ? null : new Date(Date.now() + retryDelay),
    },
  });
}
