import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { processAllPending } from '@/lib/pipeline/process';
import { buildClusterPendingWhere } from '@/lib/pipeline/cluster';

describe('自动流水线来源资格', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.article.count).mockResolvedValue(0);
    vi.mocked(db.article.findMany).mockResolvedValue([]);
    vi.mocked(db.article.updateMany).mockResolvedValue({ count: 0 });
  });

  it('正文重置、恢复、计数、取批次和日期修复查询都排除已删除来源', async () => {
    vi.mocked(db.$executeRaw).mockResolvedValue(0);
    vi.mocked(db.$queryRaw).mockImplementation((async (strings: TemplateStringsArray) => (
      strings.join('?').includes('COUNT(*)') ? [{ count: 0n }] : []
    )) as never);
    await processAllPending();
    expect(db.$executeRaw).toHaveBeenCalledTimes(2);
    expect(db.article.updateMany).not.toHaveBeenCalled();
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    expect(db.article.findMany).toHaveBeenCalledTimes(1);
    for (const call of vi.mocked(db.$executeRaw).mock.calls) {
      expect(String(call[0])).toContain('sources');
      expect(String(call[0])).toContain('deletedAt IS NULL');
    }
    for (const call of vi.mocked(db.$queryRaw).mock.calls) {
      expect(String(call[0])).toContain('deletedAt IS NULL');
    }
    for (const mock of [db.article.updateMany, db.article.findMany]) {
      for (const [query] of vi.mocked(mock).mock.calls) {
        expect(query?.where?.source).toEqual({ is: { deletedAt: null } });
      }
    }
  });
  it('聚类强制重试仍排除已删除来源', () => {
    for (const forceRetry of [false, true]) {
      expect(buildClusterPendingWhere(new Date(), forceRetry).source).toEqual({ is: { deletedAt: null } });
    }
  });
});
