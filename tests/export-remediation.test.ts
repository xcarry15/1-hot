import { describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { DEFAULT_EXPORT_FILTER } from '@/contracts/data-export';

vi.mock('@/lib/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/settings')>();
  return {
    ...actual,
    getWebhookConfigs: vi.fn(async () => [{ url: 'https://hook/a', remark: 'A', enabled: true }]),
  };
});

import { buildExportWorkbook } from '@/lib/export/export-workbook';

const snapshotAt = new Date('2026-12-27T00:00:00Z');

function makeArticle(id: string, representative: boolean) {
  return {
    id,
    sourceId: 's1',
    url: `https://example.com/${id}`,
    title: `文章 ${id}`,
    originalSource: null,
    rawContent: '',
    cleanContent: '正文',
    contentHash: 'hash',
    eventId: 'e1',
    clusterStatus: 'clustered',
    clusteredAt: snapshotAt,
    clusterError: null,
    clusterRetryCount: 0,
    nextClusterRetryAt: null,
    eventSubjects: '[]',
    eventAction: '',
    eventObject: '',
    eventKey: '',
    eventKeyConfidence: null,
    fetchStatus: 'fetched',
    fetchError: null,
    fetchRetryCount: 0,
    nextFetchRetryAt: null,
    technicalIgnoredAt: null,
    technicalIgnoredStages: '',
    articleBody: '',
    relevance: 90,
    summary: '摘要',
    brand: '["品牌"]',
    category: '零售',
    keyPoints: '[]',
    score: 85,
    keywordMatched: false,
    industryTitleMatched: false,
    keywordRetentionReason: '',
    eventScore: 85,
    contentScore: 80,
    rawScore: 82,
    adProbability: 5,
    aiConfidence: 90,
    scorePolicyVersion: 'v1',
    aiModel: 'm',
    aiProvider: 'p',
    promptHash: 'h',
    scorePolicySnapshot: '{}',
    promptVersion: 'v1',
    aiStatus: 'done',
    aiError: null,
    aiSnapshot: '{}',
    manualOverrides: '[]',
    manualCorrectedAt: null,
    skipReason: null,
    skipCode: '',
    lowConfidenceReviewStatus: 'pending',
    aiRetryCount: 0,
    nextAiRetryAt: null,
    isAd: false,
    publicOverride: 'auto',
    publicStatus: 'published',
    publicPublishedAt: snapshotAt,
    publicRevokedAt: null,
    publicPublicationReason: 'eligible',
    publicPublicationEvaluatedAt: snapshotAt,
    publicContentUpdatedAt: snapshotAt,
    viewCount: 999, // 旧列不再作为导出互动真相
    originalClickCount: 999,
    publishedAt: snapshotAt,
    createdAt: snapshotAt,
    updatedAt: snapshotAt,
    source: {
      id: 's1', name: '来源', type: 'html', url: 'https://example.com',
      parserConfig: '{}', enabled: true, publicEnabled: true, status: 'normal',
      consecutiveFailures: 0, circuitBreakerUntil: null, lastFetchedAt: snapshotAt,
      createdAt: snapshotAt, updatedAt: snapshotAt, deletedAt: null,
    },
    event: {
      id: 'e1', status: 'active', clusterReviewStatus: 'confirmed', publicStatus: 'published',
      representativeArticleId: 'a1', representativeManual: false, articleCount: 2,
      mergedIntoId: null, pushedAt: snapshotAt, viewCount: 9, originalClickCount: 2,
    },
    representedEvent: representative ? { id: 'e1', representativeManual: false } : null,
    keywordHits: [],
  };
}

function makeDb(options: { deliveries?: Array<Record<string, unknown>> } = {}) {
  const articles = [makeArticle('a1', true), makeArticle('a2', false)];
  const interactionCalls: Array<Record<string, unknown>> = [];
  let pageRead = false;
  let eventPages = 0;
  const model = (rows: unknown[] = []) => ({
    count: async () => rows.length,
    findMany: async (args?: { cursor?: unknown; skip?: number }) => {
      if (args?.cursor || args?.skip) return [];
      return rows;
    },
  });
  const matches = (article: ReturnType<typeof makeArticle>, where: Record<string, unknown> | undefined) => {
    const conditions = Array.isArray(where?.AND) ? where.AND as Array<Record<string, unknown>> : [];
    for (const condition of conditions) {
      const eventId = condition.eventId as { in?: string[] } | undefined;
      if (eventId?.in && !eventId.in.includes(article.eventId)) return false;
    }
    return true;
  };
  return {
    article: {
      count: async (args: { where?: Record<string, unknown> }) => articles.filter((article) => matches(article, args?.where)).length,
      findMany: async (args: { where?: Record<string, unknown> }) => {
        if (pageRead) return [];
        pageRead = true;
        return articles.filter((article) => matches(article, args?.where));
      },
    },
    event: {
      findMany: async (args: { where?: { id?: unknown; mergedIntoId?: unknown } }) => {
        eventPages++;
        if (args?.where?.mergedIntoId) return [];
        if (args?.where?.id) return [{ id: 'e1', pushedAt: snapshotAt }];
        return [{ id: 'e1', pushedAt: snapshotAt }];
      },
    },
    pushTarget: {
      findMany: async () => [{ id: 't1' }],
    },
    pushDelivery: {
      findMany: async () => options.deliveries ?? [{
        eventId: 'e1', targetId: 't1', status: 'succeeded',
        representativeArticleId: 'a1', updatedAt: snapshotAt, createdAt: snapshotAt, leaseExpiresAt: null,
      }],
    },
    eventInteractionDaily: {
      groupBy: async (args: Record<string, unknown>) => {
        interactionCalls.push(args);
        return [{ eventId: 'e1', _sum: { viewCount: 5, originalClickCount: 2, feishuClickCount: 3 } }];
      },
    },
    discardedItem: model(),
    source: model(),
    fetchLog: model(),
    keyword: model(),
    keywordCandidate: model(),
    pushLog: model(),
    articleReviewAudit: model([{
      id: 'audit-1', articleId: 'a1', kind: 'low_confidence', action: 'confirm',
      actor: 'admin', detail: '{"aiConfidence":55}', createdAt: snapshotAt,
    }]),
    _eventPages: () => eventPages,
    _interactionCalls: interactionCalls,
  };
}

function readArticles(buffer: Buffer) {
  const workbook = XLSX.read(buffer, { cellDates: true });
  const sheet = workbook.Sheets['文章数据'];
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' });
}

describe('31 互动日表导出与 21 投递摘要口径', () => {
  it('代表行填 Event 互动计数（含飞书），非代表行留空且不用旧 Article 计数', async () => {
    const result = await buildExportWorkbook(makeDb() as never, DEFAULT_EXPORT_FILTER, snapshotAt);
    const rows = readArticles(result.buffer);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      '文章 ID': 'a1',
      是否代表文章: true,
      '浏览次数（事件代表行）': 5,
      '原文点击次数（事件代表行）': 2,
      '飞书原文点击次数（事件代表行）': 3,
      '互动历史覆盖说明': 'Event 累计互动高于日表覆盖（历史缺失/未知）',
      投递摘要状态码: 'complete',
      当前处理结论: '已公开并已推送',
    });
    expect(rows[1]).toMatchObject({
      '文章 ID': 'a2',
      是否代表文章: false,
      '浏览次数（事件代表行）': '',
      '原文点击次数（事件代表行）': '',
      '飞书原文点击次数（事件代表行）': '',
      '互动历史覆盖说明': '',
    });
    const workbook = XLSX.read(result.buffer, { cellDates: true });
    const audits = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets['复核审计'], { defval: '' });
    expect(audits[0]).toMatchObject({
      '复核审计 ID': 'audit-1',
      '文章 ID': 'a1',
      复核类型: 'low_confidence',
      复核动作: 'confirm',
      操作者: 'admin',
    });
  });

  it('pushed=yes 只返回当前启用目标全部成功的 Event，pushed=no 排除它', async () => {
    const yes = await buildExportWorkbook(
      makeDb() as never,
      { ...DEFAULT_EXPORT_FILTER, pushed: 'yes' },
      snapshotAt,
    );
    expect(readArticles(yes.buffer)).toHaveLength(2);

    const failed = makeDb({
      deliveries: [{
        eventId: 'e1', targetId: 't1', status: 'failed',
        representativeArticleId: 'a1', updatedAt: snapshotAt, createdAt: snapshotAt, leaseExpiresAt: null,
      }],
    });
    const no = await buildExportWorkbook(failed as never, { ...DEFAULT_EXPORT_FILTER, pushed: 'yes' }, snapshotAt);
    expect(readArticles(no.buffer)).toHaveLength(0);

    const failedNo = makeDb({
      deliveries: [{
        eventId: 'e1', targetId: 't1', status: 'failed',
        representativeArticleId: 'a1', updatedAt: snapshotAt, createdAt: snapshotAt, leaseExpiresAt: null,
      }],
    });
    const noRows = await buildExportWorkbook(failedNo as never, { ...DEFAULT_EXPORT_FILTER, pushed: 'no' }, snapshotAt);
    const exported = readArticles(noRows.buffer);
    expect(exported).toHaveLength(2);
    expect(exported[0]).toMatchObject({
      投递摘要状态码: 'failed',
      当前处理结论: expect.stringContaining('失败'),
    });
  });

  it('来源筛选按发生时 sourceId 过滤互动日表', async () => {
    const db = makeDb();
    await buildExportWorkbook(db as never, { ...DEFAULT_EXPORT_FILTER, sourceIds: ['s1'] }, snapshotAt);
    expect(db._interactionCalls[0]).toMatchObject({ where: { sourceId: { in: ['s1'] } } });
  });
});
