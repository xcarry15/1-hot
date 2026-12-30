import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { clusterArticle, findRecentPushedEventDuplicate } from '@/lib/event-clustering-service';

vi.mock('@/lib/event/event-recalculation-service', () => ({ recalculateEvent: vi.fn() }));
vi.mock('@/lib/public-publication-service', () => ({ refreshEventPublicPublication: vi.fn() }));

const now = new Date('2026-10-08T08:00:00Z');
const content = '手作奶茶品牌公布门店数量与排队时长。文章比较了几个品牌的经营数据和人工成本。'.repeat(10);
function article(overrides: Record<string, unknown> = {}) {
  return {
    id: 'new', title: '手作奶茶杀疯了！等一杯4小时，品牌却加速狂飙？',
    cleanContent: content, contentHash: '', eventSubjects: '[]', eventAction: '',
    eventObject: '', eventKey: '', eventKeyConfidence: 0, publishedAt: now,
    createdAt: now, aiStatus: 'done', clusterStatus: 'pending', ...overrides,
  };
}

describe('缺少单一事件身份的转载归并', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.$transaction).mockImplementation((async (operation: (client: typeof db) => Promise<unknown>) => operation(db)) as never);
    vi.mocked(db.article.findUnique).mockResolvedValue(article() as never);
    vi.mocked(db.article.findMany).mockResolvedValue([] as never);
    vi.mocked(db.$queryRaw).mockResolvedValue([] as never);
    vi.mocked(db.event.findUnique).mockResolvedValue({ firstSeenAt: now, lastSeenAt: now } as never);
    vi.mocked(db.event.create).mockResolvedValue({ id: 'independent' } as never);
    vi.mocked(db.event.findMany).mockResolvedValue([{
      id: 'existing', representativeArticleId: 'old', clusterReviewStatus: 'confirmed',
      representativeArticle: article({ id: 'old', title: '手作奶茶杀疯了，等一杯4小时，品牌却加速狂飙？' }),
      articles: [],
    }] as never);
  });

  it('同标题近全文转载即使没有事件身份也归入已有Event', async () => {
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'existing', action: 'attach' });
    expect(db.event.create).not.toHaveBeenCalled();
    expect(db.article.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ eventId: 'existing', clusterStatus: 'clustered' }),
    }));
  });

  it('规范化标题相同的无身份稿即使正文不同也归入已有事件', async () => {
    vi.mocked(db.article.findUnique).mockResolvedValue(article({ cleanContent: '新的文章介绍消费者购买习惯，与旧稿事实完全不同。'.repeat(10) }) as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'existing', action: 'attach' });
  });

  it('多事件快讯仍保持单篇独立，不并入一个子事件', async () => {
    vi.mocked(db.article.findUnique).mockResolvedValue(article({ title: '行业快讯：品牌A收购公司；品牌B上海首店开业' }) as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'independent', action: 'create' });
    expect(db.event.findMany).toHaveBeenCalled();
  });

  it('多事件快讯的规范化同标题转载仍归入已有事件', async () => {
    const title = '行业快讯：品牌A收购公司；品牌B上海首店开业';
    vi.mocked(db.article.findUnique).mockResolvedValue(article({ title }) as never);
    vi.mocked(db.event.findMany).mockResolvedValue([{
      id: 'existing', representativeArticleId: 'old', clusterReviewStatus: 'confirmed',
      representativeArticle: article({ id: 'old', title: '行业快讯 品牌Ａ收购公司 品牌Ｂ上海首店开业' }), articles: [],
    }] as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'existing', action: 'attach' });
  });

  it('规范化标题从时间窗候选召回旧非代表文章，也阻止近期重复推送', async () => {
    const old = article({ id: 'old-match', title: '手作奶茶杀疯了，等一杯4小时，品牌却加速狂飙？', cleanContent: '不同正文', eventKey: '' });
    vi.mocked(db.$queryRaw).mockImplementation((async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('WITH RECURSIVE')) return [{ id: 'old-event' }];
      if (sql.includes('INDEXED BY articles_publishedAt_createdAt_id_idx')) {
        if (sql.includes('articles.publishedAt IS NULL')) return [];
        return [{ id: old.id, title: old.title, publishedAt: now, createdAt: now }];
      }
      return [];
    }) as never);
    vi.mocked(db.event.findMany).mockImplementation((async (args: {
      where?: { id?: { in?: string[] }; pushedAt?: unknown; OR?: unknown };
      select?: { articles?: { where?: { id?: unknown } } };
    }) => {
      if (args.select?.articles?.where?.id) return [{ id: 'old-event', representativeArticleId: 'other', clusterReviewStatus: 'confirmed', representativeArticle: null, articles: [old] }] as never;
      if (args.select?.articles) return [] as never;
      if (args.where?.id?.in?.includes('old-event')) return [{ id: 'old-event', mergedIntoId: null }] as never;
      return [] as never;
    }) as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'old-event', action: 'attach' });
    await expect(findRecentPushedEventDuplicate('new', 'new-event')).resolves.toMatchObject({ eventId: 'old-event', evidence: { exactTitle: true } });
    const titleQueries = vi.mocked(db.$queryRaw).mock.calls.filter((call) =>
      (Array.isArray(call[0]) ? call[0].join('?') : String((call[0] as { sql?: string }).sql ?? '')).includes('INDEXED BY articles_publishedAt_createdAt_id_idx'),
    );
    expect(titleQueries.length).toBeGreaterThanOrEqual(2);
    const eventQueries = vi.mocked(db.event.findMany).mock.calls;
    expect(eventQueries.some(([args]) => (
      args?.where?.status === 'active'
      && Array.isArray(args?.where?.OR)
      && args.where.OR.some((entry: unknown) => { const item = entry as { deliveries?: unknown; mergedEvents?: unknown } | null; return Boolean(item?.deliveries || item?.mergedEvents); })
    ))).toBe(true);
  });
  it('窗口内超过 500 篇候选按时间稳定键集分页并还原原匹配次序', async () => {
    const old = article({ id: 'z-match', title: '手作奶茶杀疯了！等一杯4小时，品牌却加速狂飙？' });
    const sameCreatedAt = new Date('2026-10-08T07:00:00Z');
    const firstPage = Array.from({ length: 500 }, (_, i) => ({
      id: `p-${String(i).padStart(3, '0')}`,
      title: '无关',
      createdAt: sameCreatedAt,
    }));
    vi.mocked(db.$queryRaw)
      .mockResolvedValueOnce(firstPage as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([{
        id: old.id, title: old.title, publishedAt: new Date('2026-10-08T08:00:00Z'), createdAt: sameCreatedAt,
      }] as never);
    vi.mocked(db.event.findMany).mockImplementation((async (args: { select: { articles: { where: { id?: unknown } } } }) => (
      args.select.articles.where.id
        ? [{ id: 'old-event', representativeArticleId: null, clusterReviewStatus: 'confirmed', representativeArticle: null, articles: [old] }]
        : []
    )) as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'old-event', action: 'attach' });
    expect(db.$queryRaw).toHaveBeenCalledTimes(3);
    const firstRaw = vi.mocked(db.$queryRaw).mock.calls[0][0];
    const nullFirstSql = Array.isArray(firstRaw) ? firstRaw.join('?') : String((firstRaw as { sql?: string }).sql ?? '');
    expect(nullFirstSql).toContain('INDEXED BY articles_publishedAt_createdAt_id_idx');
    expect(nullFirstSql).toContain('articles.publishedAt IS NULL');
    expect(nullFirstSql).toContain('ORDER BY articles.createdAt ASC, articles.id ASC');
    expect(nullFirstSql).toContain('LIMIT 500');
    const nullSecondCall = vi.mocked(db.$queryRaw).mock.calls[1];
    const nullCursor = nullSecondCall.slice(1)
      .find((value: unknown) => Boolean(value && typeof value === 'object' && 'sql' in value)) as { sql: string; values: unknown[] };
    expect(nullCursor.sql).toContain('articles.createdAt >');
    expect(nullCursor.sql).toContain('articles.id >');
    expect(nullCursor.values).toContain(sameCreatedAt.getTime());
    expect(nullCursor.values).toContain('p-499');
    const thirdRaw = vi.mocked(db.$queryRaw).mock.calls[2][0];
    const nonNullSql = Array.isArray(thirdRaw) ? thirdRaw.join('?') : String((thirdRaw as { sql?: string }).sql ?? '');
    expect(nonNullSql).toContain('articles.publishedAt IS NOT NULL');
    expect(nonNullSql).toContain('ORDER BY articles.publishedAt ASC, articles.createdAt ASC, articles.id ASC');
  });
  it('非空相同发布时间页边界按键集继续并保留 id 次序', async () => {
    const old = article({ id: 'z-match', title: '手作奶茶杀疯了！等一杯4小时，品牌却加速狂飙？' });
    const publishedAt = new Date('2026-10-08T08:00:00Z');
    const createdAt = new Date('2026-10-08T07:00:00Z');
    const firstPage = Array.from({ length: 500 }, (_, i) => ({
      id: `q-${String(i).padStart(3, '0')}`, title: '无关', publishedAt, createdAt,
    }));
    vi.mocked(db.$queryRaw)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce(firstPage as never)
      .mockResolvedValueOnce([{ id: old.id, title: old.title, publishedAt, createdAt }] as never);
    vi.mocked(db.event.findMany).mockImplementation((async (args: { select: { articles: { where: { id?: unknown } } } }) => (
      args.select.articles.where.id
        ? [{ id: 'old-event', representativeArticleId: null, clusterReviewStatus: 'confirmed', representativeArticle: null, articles: [old] }]
        : []
    )) as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'old-event', action: 'attach' });
    expect(db.$queryRaw).toHaveBeenCalledTimes(3);
    const secondCall = vi.mocked(db.$queryRaw).mock.calls[2];
    const cursorFragment = secondCall.slice(1)
      .find((value: unknown) => Boolean(value && typeof value === 'object' && 'sql' in value)) as { sql: string; values: unknown[] };
    expect(cursorFragment.sql).toContain('articles.publishedAt >');
    expect(cursorFragment.sql).toContain('articles.publishedAt =');
    expect(cursorFragment.values).toContain(publishedAt.getTime());
    expect(cursorFragment.values).toContain(createdAt.getTime());
    expect(cursorFragment.values).toContain('q-499');
  });
  it('近期推送候选查询失败向上抛出，不吞异常漏掉防重', async () => {
    vi.mocked(db.$queryRaw).mockRejectedValueOnce(new Error('database is locked'));
    await expect(findRecentPushedEventDuplicate('new', 'new-event')).rejects.toThrow('database is locked');
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('精确命中的旧非代表成员超过最新12篇窗口时仍参与归并', async () => {
    const incoming = article({ contentHash: 'same-body' });
    const matched = article({ id: 'old-matched', contentHash: 'same-body', createdAt: new Date('2026-10-01') });
    const recent = Array.from({ length: 12 }, (_, i) => article({
      id: `recent-${i}`, title: `无关的新稿${i}`, cleanContent: '完全不同的主题与事实',
    }));
    vi.mocked(db.article.findUnique).mockResolvedValue(incoming as never);
    vi.mocked(db.event.findMany).mockImplementation((async (args: { select?: unknown }) => {
      // 模拟数据库：Event 因旧成员命中而被召回；关系投影决定是否带回旧成员。
      const select = args?.select as { articles?: { where?: { contentHash?: string } } };
      return [{
        id: 'existing', representativeArticleId: recent[0].id, clusterReviewStatus: 'confirmed',
        representativeArticle: recent[0], articles: select.articles?.where?.contentHash ? [matched] : recent,
      }] as never;
    }) as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'existing', action: 'attach' });
    expect(db.eventClusterAudit.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ evidence: expect.stringContaining('old-matched') }),
    }));
    vi.mocked(db.$queryRaw).mockImplementation((async (strings: TemplateStringsArray) => (
      strings.join('?').includes('WITH RECURSIVE') ? [{ id: 'existing' }] : []
    )) as never);
    await expect(findRecentPushedEventDuplicate('new', 'another-event')).resolves.toMatchObject({
      eventId: 'existing', evidence: { matchedMemberArticleId: 'old-matched', fingerprintMatch: true },
    });
  });

  it('高相似分但阶段冲突的15个候选不能挤掉同稿 exact 决策', async () => {
    const incoming = article({
      title: '测试品牌正式开业北京旗舰店', contentHash: 'same-body', eventKey: 'shared-key',
      eventSubjects: '["测试品牌"]', eventAction: '正式开业', eventObject: '北京旗舰店', eventKeyConfidence: 90,
    });
    vi.mocked(db.article.findUnique).mockResolvedValue(incoming as never);
    const exactMember = article({ id: 'exact-member', title: '转载标题不同', contentHash: 'same-body' });
    vi.mocked(db.event.findMany).mockResolvedValue([
      ...Array.from({ length: 15 }, (_, i) => ({
        id: `conflict-event-${i}`, representativeArticleId: `conflict-${i}`, clusterReviewStatus: 'confirmed',
        representativeArticle: {
          ...incoming, id: `conflict-${i}`, contentHash: `different-${i}`,
          title: '测试品牌计划开业北京旗舰店', eventAction: '计划开业',
        }, articles: [],
      })),
      { id: 'exact-event', representativeArticleId: exactMember.id, clusterReviewStatus: 'confirmed', representativeArticle: exactMember, articles: [] },
    ] as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'exact-event', action: 'attach' });
  });

  it('12篇较新的同key冲突稿不能挤掉较旧的同哈希强证据', async () => {
    const incoming = article({
      contentHash: 'same-body', eventKey: 'shared-key', eventSubjects: '["测试品牌"]',
      eventAction: '正式开业', eventObject: '北京旗舰店', eventKeyConfidence: 90,
    });
    const matched = { ...incoming, id: 'old-matched', createdAt: new Date('2026-10-01') };
    const members = [matched, ...Array.from({ length: 12 }, (_, i) => ({
      ...incoming, id: `conflict-${i}`, contentHash: `other-${i}`,
      title: '测试品牌计划开业', eventAction: '计划开业', cleanContent: '计划中的新店尚未开业',
      createdAt: new Date(now.getTime() + i),
    }))];
    vi.mocked(db.article.findUnique).mockResolvedValue(incoming as never);
    vi.mocked(db.event.findMany).mockImplementation((async (args: { select?: unknown }) => {
      // 按实际查询的 where/orderBy/take 筛选，防止 mock 隐藏窗口截断。
      const select = args?.select as { articles: { where: Record<string, unknown>; take: number } };
      const where = select.articles.where;
      const rows = members.filter((member) => {
        if (where.contentHash && member.contentHash !== where.contentHash) return false;
        if (where.eventKey && member.eventKey !== where.eventKey) return false;
        if (where.title && member.title !== where.title) return false;
        return true;
      }).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, select.articles.take);
      return rows.length ? [{
        id: 'existing', representativeArticleId: members[1].id, clusterReviewStatus: 'confirmed',
        representativeArticle: members[1], articles: rows,
      }] as never : [];
    }) as never);
    await expect(clusterArticle('new')).resolves.toEqual({ eventId: 'existing', action: 'attach' });
    expect(db.eventClusterAudit.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ evidence: expect.stringContaining('old-matched') }),
    }));
  });
});
