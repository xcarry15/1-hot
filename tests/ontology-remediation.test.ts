import { describe, expect, it, vi } from 'vitest';
import {
  projectEventLifecycleToArticle,
  transitionPublicLifecycle,
} from '@/lib/public-state-transition';
import {
  summarizeDeliveryStates,
  statusFromDelivery,
} from '@/lib/push/delivery-summary';
import {
  isBusinessSkip,
  isContentShortSkip,
  isTechnicalSkip,
  parseLegacySkipReason,
  resolveSkipCode,
  SKIP_CODES,
  technicalSkipWhere,
} from '@/lib/article-skip-reason';
import { normalizeBrandList, serializeBrands, splitBrands } from '@/lib/shared/article-codecs';
import {
  allTechnicalStagesIgnored,
  isTechnicalStageIgnored,
  parseIgnoredTechnicalStages,
  withTechnicalStageIgnore,
} from '@/lib/technical-ignore';
import { jobResultSchemaVersion, parseJobResult, withJobResultSchema, runtimeSourceIdsFromJob } from '@/lib/job-result';
import { buildAiResetData } from '@/lib/article-ai-reset';
import {
  buildFeishuOriginalUrl,
  decodeFeishuOriginalLink,
  verifyFeishuOriginalLink,
} from '@/lib/push/feishu-original-link';

describe('19 公开状态幂等迁移', () => {
  const now = new Date('2026-12-27T00:00:00Z');

  it('从未公开且无代表保持 unpublished 且不写撤回时间', () => {
    const result = transitionPublicLifecycle(
      { publicStatus: 'unpublished', publicPublishedAt: null, publicRevokedAt: null },
      false,
      now,
    );
    expect(result).toEqual({ status: 'unpublished', publishedAt: null, revokedAt: null });
  });

  it('已公开发布后撤回只写一次撤回时间，重复刷新保持幂等', () => {
    const first = transitionPublicLifecycle(
      {
        publicStatus: 'published',
        publicPublishedAt: new Date('2026-12-01T00:00:00Z'),
        publicRevokedAt: null,
      },
      false,
      now,
    );
    expect(first).toEqual({
      status: 'revoked',
      publishedAt: new Date('2026-12-01T00:00:00Z'),
      revokedAt: now,
    });
    const repeated = transitionPublicLifecycle(
      { publicStatus: first.status, publicPublishedAt: first.publishedAt, publicRevokedAt: first.revokedAt },
      false,
      new Date('2026-12-28T00:00:00Z'),
    );
    expect(repeated).toEqual(first);
  });

  it('重新具备合格代表并公开时清空撤回时间，代表投影同步事件状态', () => {
    const event = transitionPublicLifecycle(
      {
        publicStatus: 'revoked',
        publicPublishedAt: new Date('2026-12-01T00:00:00Z'),
        publicRevokedAt: now,
      },
      true,
      new Date('2026-12-29T00:00:00Z'),
    );
    expect(event).toEqual({
      status: 'published',
      publishedAt: new Date('2026-12-01T00:00:00Z'),
      revokedAt: null,
    });
    expect(projectEventLifecycleToArticle(event, { publicPublishedAt: null }, now)).toMatchObject({
      status: 'published',
      revokedAt: null,
    });
  });
});

describe('21 推送投递摘要三类口径', () => {
  it('当前启用目标全部成功才 currentComplete', () => {
    const summary = summarizeDeliveryStates([{ latestStatus: 'success' }, { latestStatus: 'success' }]);
    expect(summary).toMatchObject({ status: 'complete', currentComplete: true, historySent: true });
  });

  it.each([
    [[{ latestStatus: 'success' }, { latestStatus: 'failure' }], 'partial'],
    [[{ latestStatus: 'success' }, { latestStatus: 'unknown' }], 'unknown'],
    [[{ latestStatus: 'success' }, { latestStatus: 'sending' }], 'sending'],
    [[{ latestStatus: 'failure' }, { latestStatus: 'failure' }], 'failed'],
    [[{ latestStatus: 'never_attempted' }], 'never_attempted'],
  ] as const)('非全部成功组合不伪装当前完成：%j → %s', (states, status) => {
    const summary = summarizeDeliveryStates([...states]);
    expect(summary.status).toBe(status);
    expect(summary.currentComplete).toBe(false);
  });

  it('停用目标历史成功只算历史发送，当前无启用目标不算当前完成', () => {
    const summary = summarizeDeliveryStates([], { historySent: true });
    expect(summary).toMatchObject({
      status: 'history_only',
      currentComplete: false,
      historySent: true,
      label: expect.stringContaining('历史已发送'),
    });
  });

  it('sending 按租约区分进行中与过期 unknown', () => {
    const now = new Date('2026-12-27T00:00:00Z');
    expect(statusFromDelivery('sending', new Date('2026-12-27T00:01:00Z'), now)).toBe('sending');
    expect(statusFromDelivery('sending', new Date('2026-12-26T23:59:00Z'), now)).toBe('unknown');
    expect(statusFromDelivery('sending', null, now)).toBe('unknown');
  });
});

describe('09 稳定跳过结果码与旧中文兼容', () => {
  it('四类原因解析稳定码，业务只读稳定码', () => {
    expect(resolveSkipCode({ skipCode: SKIP_CODES.technicalExhausted, skipReason: '任意中文' }))
      .toBe('technical_exhausted');
    expect(parseLegacySkipReason('AI 连续失败 5 次，已放弃')).toBe('technical_exhausted');
    expect(parseLegacySkipReason('内容不足（< 80 字符）')).toBe('content_short');
    expect(parseLegacySkipReason('软文')).toBe('ad');
    expect(parseLegacySkipReason('无价值', true)).toBe('ad');
    expect(parseLegacySkipReason('无价值')).toBe('no_value');
  });

  it('内容不足不进入技术异常；技术条件同时覆盖稳定码与旧行', () => {
    expect(isTechnicalSkip({ skipCode: 'technical_exhausted' })).toBe(true);
    expect(isTechnicalSkip({ skipReason: 'AI 连续失败 3 次' })).toBe(true);
    expect(isContentShortSkip({ skipCode: 'content_short' })).toBe(true);
    expect(isTechnicalSkip({ skipCode: 'content_short' })).toBe(false);
    expect(isBusinessSkip({ skipCode: 'ad' })).toBe(true);
    expect(isBusinessSkip({ skipCode: 'no_value' })).toBe(true);
    expect(technicalSkipWhere()).toMatchObject({
      OR: [
        { skipCode: 'technical_exhausted' },
        { skipCode: '', skipReason: { startsWith: 'AI 连续失败' } },
      ],
    });
  });
});

describe('15 品牌集合规范化', () => {
  it('竖线、逗号、JSON 数组及数组内嵌分隔符归一为相同集合', () => {
    expect(normalizeBrandList('星巴克|瑞幸')).toEqual(['星巴克', '瑞幸']);
    expect(normalizeBrandList('星巴克,瑞幸，星巴克')).toEqual(['星巴克', '瑞幸']);
    expect(normalizeBrandList('["星巴克|瑞幸"]')).toEqual(['星巴克', '瑞幸']);
    expect(serializeBrands(['星巴克|瑞幸'])).toBe('["星巴克","瑞幸"]');
    expect(serializeBrands('星巴克，瑞幸')).toBe('["星巴克","瑞幸"]');
    expect(splitBrands('["星巴克|瑞幸"]')).toEqual(['星巴克', '瑞幸']);
  });
});

describe('29 技术忽略按阶段隔离', () => {
  it('忽略抓取阶段不会隐藏 AI/集群/推送阶段', () => {
    const state = withTechnicalStageIgnore({ technicalIgnoredAt: null, technicalIgnoredStages: '' }, 'process', true);
    expect(isTechnicalStageIgnored(state, 'process')).toBe(true);
    expect(isTechnicalStageIgnored(state, 'ai')).toBe(false);
    expect(isTechnicalStageIgnored(state, 'push')).toBe(false);
    expect(allTechnicalStagesIgnored(state)).toBe(false);
  });

  it('恢复单一阶段只移除该项并保留其他阶段', () => {
    const all = withTechnicalStageIgnore({ technicalIgnoredAt: null, technicalIgnoredStages: '' }, 'all', true);
    const restored = withTechnicalStageIgnore(all, 'process', false);
    expect(parseIgnoredTechnicalStages(restored)).toEqual(new Set(['ai', 'cluster', 'push']));
    const none = withTechnicalStageIgnore(restored, 'all', false);
    expect(none).toEqual({ technicalIgnoredAt: null, technicalIgnoredStages: '' });
  });

  it('旧行只有 technicalIgnoredAt 时按全阶段兼容', () => {
    expect(parseIgnoredTechnicalStages({ technicalIgnoredAt: new Date(), technicalIgnoredStages: '' }))
      .toEqual(new Set(['process', 'ai', 'cluster', 'push']));
  });
});

describe('13 AI 重置保留最近快照证据', () => {
  it('重置清理字段但不清空 aiSnapshot 与人工覆盖列表', () => {
    const reset = buildAiResetData();
    expect(reset).not.toHaveProperty('aiSnapshot');
    expect(reset).not.toHaveProperty('manualOverrides');
    expect(reset).toMatchObject({ skipCode: '', aiStatus: 'pending' });
  });
});

describe('30 任务结果版本与历史形状兼容', () => {
  it('新结果带 schemaVersion，旧结果解析为 0 并保留原字段', () => {
    const wrapped = withJobResultSchema({ stages: { ai: { processed: 1 } } });
    expect(wrapped.schemaVersion).toBe(1);
    expect(parseJobResult(JSON.stringify(wrapped))).toMatchObject({ schemaVersion: 1 });
    expect(jobResultSchemaVersion(parseJobResult(JSON.stringify(wrapped)))).toBe(1);
    expect(parseJobResult('{"stages":{"collect":{}}}')).toEqual({ stages: { collect: {} } });
    expect(jobResultSchemaVersion(parseJobResult('{"stages":{"collect":{}}}'))).toBe(0);
    expect(parseJobResult('{not-json')).toBeNull();
    expect(runtimeSourceIdsFromJob({ sourceIds: ['s1', 's1', 's2', 3] })).toEqual(['s1', 's2']);
  });
});

describe('32 飞书链接固化发生时归属', () => {
  it('v2 载荷签名校验并保留发送时 event/source/url，篡改失效', () => {
    vi.stubEnv('SESSION_SECRET', 'test-secret');
    try {
      const built = buildFeishuOriginalUrl('a1', 'https://example.com/a1', {
        eventId: 'e1',
        sourceId: 's1',
      });
      const url = new URL(built);
      const token = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const decoded = decodeFeishuOriginalLink(token, url.searchParams.get('sig'));
      expect(decoded).toMatchObject({
        version: 2,
        articleId: 'a1',
        eventId: 'e1',
        sourceId: 's1',
        url: 'https://example.com/a1',
      });
      expect(verifyFeishuOriginalLink(token, 'x'.repeat(43))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('旧 v1 链接仍可验证', () => {
    vi.stubEnv('SESSION_SECRET', 'test-secret');
    try {
      const built = buildFeishuOriginalUrl('a1', 'https://example.com/a1');
      const url = new URL(built);
      expect(url.pathname).toBe('/go/feishu/a1');
      expect(verifyFeishuOriginalLink('a1', url.searchParams.get('sig'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
