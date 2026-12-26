import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  articleFindUnique: vi.fn(),
  articleUpdateMany: vi.fn(),
  auditCreate: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    article: { findUnique: mocks.articleFindUnique, updateMany: mocks.articleUpdateMany },
    articleReviewAudit: { create: mocks.auditCreate },
    $transaction: mocks.transaction,
  },
}));

import { setLowConfidenceDisposition } from '@/lib/article-review-service';
import { restoreArticleIdentityFromSnapshot } from '@/lib/article-identity-recovery';
import { updateTechnicalIgnoreState } from '@/lib/technical-work-queue-service';

function mockTransaction() {
  const tx = {
    article: { update: vi.fn().mockResolvedValue({}) },
    articleReviewAudit: { create: vi.fn().mockResolvedValue({}) },
  };
  mocks.transaction.mockImplementation(async (operation: (client: typeof tx) => unknown) => operation(tx));
  return tx;
}

describe('12 低置信人工处置三态', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.articleUpdateMany.mockResolvedValue({ count: 1 });
  });

  it('高置信文章不能进入低置信处置', async () => {
    mocks.articleFindUnique.mockResolvedValue({
      id: 'a1', aiStatus: 'done', aiConfidence: 80, lowConfidenceReviewStatus: 'pending',
    });
    await expect(setLowConfidenceDisposition('a1', 'confirm')).resolves.toBe(false);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('低置信待复核可显式确认/忽略并记录审计，不改 aiConfidence', async () => {
    const tx = mockTransaction();
    mocks.articleFindUnique.mockResolvedValue({
      id: 'a1', aiStatus: 'done', aiConfidence: 55, lowConfidenceReviewStatus: 'pending',
    });
    await expect(setLowConfidenceDisposition('a1', 'ignore')).resolves.toBe(true);
    expect(tx.article.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'a1' },
      data: expect.objectContaining({
        lowConfidenceReviewStatus: 'ignored',
        lowConfidenceReviewedBy: 'admin',
      }),
    }));
    expect(tx.article.update.mock.calls[0][0].data).not.toHaveProperty('aiConfidence');
    expect(tx.articleReviewAudit.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kind: 'low_confidence', action: 'ignore' }),
    }));
  });

  it('同状态幂等；已忽略/已确认不可被另一处置覆盖', async () => {
    mocks.articleFindUnique.mockResolvedValue({
      id: 'a1', aiStatus: 'done', aiConfidence: 55, lowConfidenceReviewStatus: 'confirmed',
    });
    await expect(setLowConfidenceDisposition('a1', 'confirm')).resolves.toBe(true);
    expect(mocks.transaction).not.toHaveBeenCalled();
    await expect(setLowConfidenceDisposition('a1', 'ignore')).resolves.toBe(false);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe('13 从 AI 快照人工恢复身份', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('快照完整时重建规范身份并重新等待聚类', async () => {
    const tx = mockTransaction();
    mocks.articleFindUnique.mockResolvedValue({
      id: 'a1',
      eventKeyConfidence: 50,
      aiSnapshot: JSON.stringify({
        eventSubjects: '["瑞幸"]',
        eventAction: '发布',
        eventObject: '季度财报',
        eventKeyConfidence: 88,
      }),
    });
    await expect(restoreArticleIdentityFromSnapshot('a1')).resolves.toBe(true);
    expect(tx.article.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventAction: '发布',
        eventObject: '季度财报',
        aiStatus: 'done',
        clusterStatus: 'pending',
        skipCode: '',
      }),
    }));
    expect(tx.articleReviewAudit.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kind: 'identity', action: 'restore_from_snapshot' }),
    }));
  });

  it('快照缺少完整身份时拒绝恢复', async () => {
    mocks.articleFindUnique.mockResolvedValue({
      id: 'a1', eventKeyConfidence: null, aiSnapshot: '{"eventSubjects":"[]"}',
    });
    await expect(restoreArticleIdentityFromSnapshot('a1')).resolves.toBe(false);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

describe('29 技术忽略按阶段操作', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.articleUpdateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({});
  });

  it('忽略抓取阶段不会连同 AI/集群/推送一起忽略', async () => {
    mocks.articleFindUnique.mockResolvedValue({
      technicalIgnoredAt: null,
      technicalIgnoredStages: '|ai|',
    });
    await expect(updateTechnicalIgnoreState('a1', 'ignore', 'process')).resolves.toBe(true);
    expect(mocks.articleUpdateMany).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: expect.objectContaining({
        technicalIgnoredStages: expect.stringContaining('|process|'),
        technicalIgnoredAt: expect.any(Date),
      }),
    });
    const stages = mocks.articleUpdateMany.mock.calls[0][0].data.technicalIgnoredStages as string;
    expect(stages).toContain('|ai|');
    expect(stages).toContain('|process|');
  });

  it('恢复 AI 阶段保留抓取阶段忽略', async () => {
    mocks.articleFindUnique.mockResolvedValue({
      technicalIgnoredAt: new Date('2026-12-01T00:00:00Z'),
      technicalIgnoredStages: '|process|ai|',
    });
    await expect(updateTechnicalIgnoreState('a1', 'restore', 'ai')).resolves.toBe(true);
    expect(mocks.articleUpdateMany.mock.calls[0][0].data).toMatchObject({
      technicalIgnoredStages: '|process|',
      technicalIgnoredAt: new Date('2026-12-01T00:00:00Z'),
    });
  });
});
