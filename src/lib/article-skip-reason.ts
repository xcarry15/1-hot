import type { Prisma } from '@prisma/client';

/** 稳定 AI 跳过结果码：业务规则只读此码，中文 skipReason 仅作展示/旧行兼容。 */
export const SKIP_CODES = {
  technicalExhausted: 'technical_exhausted',
  contentShort: 'content_short',
  ad: 'ad',
  noValue: 'no_value',
} as const;

export type SkipCode = typeof SKIP_CODES[keyof typeof SKIP_CODES];

export const SKIP_CODE_VALUES = Object.values(SKIP_CODES) as SkipCode[];

export function isSkipCode(value: unknown): value is SkipCode {
  return typeof value === 'string' && (SKIP_CODE_VALUES as string[]).includes(value);
}

/**
 * 旧数据只有中文 skipReason：仅在读取边界兼容解析，新写入必须同时写 skipCode。
 * 内容不足归业务内容门槛（不计技术异常），避免同时进入技术队列和低质量清理。
 */
export function parseLegacySkipReason(reason: string | null | undefined, isAd = false): SkipCode | null {
  if (!reason) return null;
  if (reason.startsWith('AI 连续失败')) return SKIP_CODES.technicalExhausted;
  if (reason.startsWith('内容不足')) return SKIP_CODES.contentShort;
  if (reason === '软文') return SKIP_CODES.ad;
  if (reason === '无价值') return isAd ? SKIP_CODES.ad : SKIP_CODES.noValue;
  return null;
}

export function resolveSkipCode(input: {
  skipCode?: string | null;
  skipReason?: string | null;
  isAd?: boolean | null;
}): SkipCode | null {
  if (isSkipCode(input.skipCode)) return input.skipCode;
  return parseLegacySkipReason(input.skipReason, input.isAd === true);
}

export function isTechnicalSkip(input: { skipCode?: string | null; skipReason?: string | null; isAd?: boolean | null }): boolean {
  return resolveSkipCode(input) === SKIP_CODES.technicalExhausted;
}

export function isContentShortSkip(input: { skipCode?: string | null; skipReason?: string | null; isAd?: boolean | null }): boolean {
  return resolveSkipCode(input) === SKIP_CODES.contentShort;
}

export function isBusinessSkip(input: { skipCode?: string | null; skipReason?: string | null; isAd?: boolean | null }): boolean {
  const code = resolveSkipCode(input);
  return code === SKIP_CODES.ad || code === SKIP_CODES.noValue;
}

/** 稳定码与旧中文行兼容的 Prisma 条件；过渡期后只保留 skipCode 分支。 */
export function skipCodeWhere(code: SkipCode, legacyPrefix?: string): Prisma.ArticleWhereInput {
  return {
    OR: [
      { skipCode: code },
      ...(legacyPrefix ? [{ skipCode: '', skipReason: { startsWith: legacyPrefix } }] : []),
    ],
  };
}

export const technicalSkipWhere = (): Prisma.ArticleWhereInput =>
  skipCodeWhere(SKIP_CODES.technicalExhausted, 'AI 连续失败');

export const contentShortSkipWhere = (): Prisma.ArticleWhereInput =>
  skipCodeWhere(SKIP_CODES.contentShort, '内容不足');

/** 原生 SQL 等价条件（含旧行兼容），用于不能使用 Prisma 查询构造器的队列。 */
export const TECHNICAL_SKIP_SQL = `(skipCode = 'technical_exhausted' OR (skipCode = '' AND skipReason LIKE 'AI 连续失败%'))`;
export const CONTENT_SHORT_SKIP_SQL = `(skipCode = 'content_short' OR (skipCode = '' AND skipReason LIKE '内容不足%'))`;
