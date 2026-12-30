import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ articleFindMany: vi.fn(), queryRaw: vi.fn(), eventFindMany: vi.fn(), targetStates: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: {
  article: { findFirst: vi.fn() },
  $queryRaw: (query: TemplateStringsArray, ...values: unknown[]) => {
    const sql = query.join('?');
    if (sql.includes('push_deliveries')) return mocks.eventFindMany(sql);
    if (sql.includes('nextClusterRetryAt') && sql.includes('UNION ALL')) return mocks.queryRaw(sql, ...values);
    return mocks.articleFindMany(sql);
  },
} }));
vi.mock('@/lib/push/delivery', () => ({ getPushTargetStatesForEvents: mocks.targetStates }));

import { getTechnicalWorkQueue, hasDueTechnicalRecovery, invalidateTechnicalWorkQueueCache } from '@/lib/technical-work-queue-service';

describe('technical work queue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateTechnicalWorkQueueCache();
  });

  it('同一 Article 多种失败只计一项，Event 推送失败只归代表 Article', async () => {
    mocks.articleFindMany.mockResolvedValue([{ id: 'a1', fetchStatus: 'failed', clusterStatus: 'failed', aiStatus: 'failed', skipReason: null, nextClusterRetryAt: null, nextAiRetryAt: null }]);
    mocks.eventFindMany.mockResolvedValue([{ id: 'e1', representativeArticleId: 'a1', nextPushRetryAt: null }, { id: 'e2', representativeArticleId: 'a2', nextPushRetryAt: null }]);
    mocks.targetStates.mockResolvedValue(new Map([
      ['e1', [{ latestStatus: 'failure', latestError: 'Webhook 502' }]],
      ['e2', [{ latestStatus: 'failure', latestError: 'Webhook 502' }]],
    ]));
    const queue = await getTechnicalWorkQueue();
    expect(queue).toHaveLength(2);
    expect(queue.find((item) => item.articleId === 'a1')?.issues).toEqual(['process_failed', 'ai_failed', 'cluster_failed', 'push_failed']);
    expect(queue.find((item) => item.articleId === 'a2')?.issues).toEqual(['push_failed']);
  });

  it('已完整推送的事件再次失败时忽略旧的自动重试时间', async () => {
    mocks.articleFindMany.mockResolvedValue([]);
    mocks.eventFindMany.mockResolvedValue([{
      id: 'e1', representativeArticleId: 'a1', pushedAt: new Date(), nextPushRetryAt: new Date(Date.now() + 60_000),
    }]);
    mocks.targetStates.mockResolvedValue(new Map([['e1', [{ latestStatus: 'failure' }]]]));
    await expect(getTechnicalWorkQueue()).resolves.toEqual([
      expect.objectContaining({ articleId: 'a1', state: 'manual', retryAvailableAt: null }),
    ]);
  });

  it('投递结果未知进入人工技术待办，但不当作自动重试目标', async () => {
    mocks.articleFindMany.mockResolvedValue([]);
    mocks.eventFindMany.mockResolvedValue([{ id: 'e-unknown', representativeArticleId: 'a-unknown', nextPushRetryAt: new Date(Date.now() + 60_000), representativeArticle: { technicalIgnoredAt: null } }]);
    mocks.targetStates.mockResolvedValue(new Map([
      ['e-unknown', [{ latestStatus: 'unknown', latestError: '投递租约已过期' }]],
    ]));

    await expect(getTechnicalWorkQueue()).resolves.toEqual([
      expect.objectContaining({ articleId: 'a-unknown', issues: ['push_failed'], state: 'manual' }),
    ]);
  });

  it('只查询启用且未删除来源的技术待办', async () => {
    mocks.articleFindMany.mockResolvedValue([]);
    mocks.eventFindMany.mockResolvedValue([]);
    mocks.targetStates.mockResolvedValue(new Map());

    await getTechnicalWorkQueue();

    for (const query of [mocks.articleFindMany, mocks.eventFindMany]) {
      const sql = query.mock.calls[0][0];
      expect(sql).toContain('enabled = 1');
      expect(sql).toContain('deletedAt IS NULL');
      expect(sql).toContain('technicalIgnoredStages');
    }
  });

  it('AI 服务冷却中的 pending 文章显示为等待，不计为失败', async () => {
    mocks.articleFindMany.mockResolvedValue([{
      id: 'a-waiting', fetchStatus: 'fetched', clusterStatus: 'pending',
      aiStatus: 'pending', skipReason: null, nextFetchRetryAt: null,
      nextClusterRetryAt: null, nextAiRetryAt: new Date(Date.now() + 60_000),
    }]);
    mocks.eventFindMany.mockResolvedValue([]);
    mocks.targetStates.mockResolvedValue(new Map());

    await expect(getTechnicalWorkQueue()).resolves.toEqual([
      expect.objectContaining({ articleId: 'a-waiting', issues: ['ai_waiting'], state: 'waiting' }),
    ]);
  });

  it('AI 等待到期后会被技术恢复到期查询选中', async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ id: 'a-waiting' }]);

    await expect(hasDueTechnicalRecovery(new Date('2026-07-27T12:00:00Z'))).resolves.toBe(true);
    const sql = mocks.queryRaw.mock.calls[0][0] as string;
    expect(sql).toContain('articles.aiStatus = \'pending\'');
    expect(sql).toContain('articles.nextAiRetryAt <=');
    expect(sql).toContain('UNION ALL');
  });

  it('四个到期恢复分支都没有命中时返回 false', async () => {
    mocks.queryRaw.mockResolvedValueOnce([]);
    await expect(hasDueTechnicalRecovery(new Date('2026-07-27T12:00:00Z'))).resolves.toBe(false);
  });
});
