import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  discardedFindUnique: vi.fn(),
  discardedUpsert: vi.fn(),
  occurrenceCreate: vi.fn(),
  discoveryUpsert: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    discardedItem: { findUnique: mocks.discardedFindUnique, upsert: mocks.discardedUpsert },
    discardedItemOccurrence: { create: mocks.occurrenceCreate },
    articleDiscovery: { upsert: mocks.discoveryUpsert },
  },
}));

import { recordDiscardedItem } from '@/lib/pipeline/discarded-items';
import { recordArticleDiscovery } from '@/lib/pipeline/article-discovery';

describe('27 多来源发现与丢弃归属', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.discardedUpsert.mockResolvedValue({});
    mocks.occurrenceCreate.mockResolvedValue({});
    mocks.discoveryUpsert.mockResolvedValue({});
  });

  it('同一 URL+原因升级不覆盖首见来源与标题，并按来源保留 occurrence', async () => {
    mocks.discardedFindUnique.mockResolvedValue({
      sourceId: 'source-a', title: '首见标题', winnerArticleId: null, detail: '',
    });
    await expect(recordDiscardedItem({
      sourceId: 'source-b', title: '后续标题', url: 'https://example.com/x', reason: 'dedup:url', detail: { method: 'url' },
    })).resolves.toBe(true);
    const upsert = mocks.discardedUpsert.mock.calls[0][0];
    expect(upsert.update).not.toHaveProperty('sourceId');
    expect(upsert.update).not.toHaveProperty('title');
    expect(mocks.occurrenceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ sourceId: 'source-b', title: '后续标题', url: 'https://example.com/x', reason: 'dedup:url' }),
    });
  });

  it('同来源重复同诊断不重复堆积 occurrence', async () => {
    const detail = { method: 'url' };
    mocks.discardedFindUnique.mockResolvedValue({
      sourceId: 'source-a', title: '首见标题', winnerArticleId: null, detail: JSON.stringify(detail),
    });
    await recordDiscardedItem({
      sourceId: 'source-a', title: '首见标题', url: 'https://example.com/x', reason: 'dedup:url', detail,
    });
    expect(mocks.occurrenceCreate).not.toHaveBeenCalled();
  });

  it('同 URL 多来源发现记录 upsert 并更新最近发现时间', async () => {
    await recordArticleDiscovery('a1', 'source-b');
    expect(mocks.discoveryUpsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { articleId_sourceId: { articleId: 'a1', sourceId: 'source-b' } },
      update: { lastSeenAt: expect.any(Date) },
    }));
  });
});
