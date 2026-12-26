import type { Prisma } from '@prisma/client';

export const TECHNICAL_STAGES = ['process', 'ai', 'cluster', 'push'] as const;
export type TechnicalStage = typeof TECHNICAL_STAGES[number];

export function isTechnicalStage(value: unknown): value is TechnicalStage {
  return typeof value === 'string' && (TECHNICAL_STAGES as readonly string[]).includes(value);
}

export interface TechnicalIgnoreSlice {
  technicalIgnoredAt?: Date | null;
  technicalIgnoredStages?: string | null;
}

export function parseIgnoredTechnicalStages(article: TechnicalIgnoreSlice): Set<TechnicalStage> {
  const tokens = (article.technicalIgnoredStages || '')
    .split('|')
    .filter(isTechnicalStage);
  if (tokens.length > 0) return new Set(tokens);
  // 旧行只有 technicalIgnoredAt：视为全阶段忽略；新写入总是带 stage tokens。
  if (article.technicalIgnoredAt) return new Set(TECHNICAL_STAGES);
  return new Set();
}

export function serializeTechnicalStages(stages: Iterable<TechnicalStage>): string {
  const values = [...new Set(stages)];
  return values.length > 0 ? `|${values.join('|')}|` : '';
}

export function withTechnicalStageIgnore<T extends TechnicalIgnoreSlice>(
  article: T,
  stage: TechnicalStage | 'all',
  ignore: boolean,
  now = new Date(),
): { technicalIgnoredAt: Date | null; technicalIgnoredStages: string } {
  const stages = parseIgnoredTechnicalStages(article);
  if (ignore) {
    if (stage === 'all') for (const item of TECHNICAL_STAGES) stages.add(item);
    else stages.add(stage);
  } else if (stage === 'all') {
    stages.clear();
  } else {
    stages.delete(stage);
  }
  return {
    technicalIgnoredStages: serializeTechnicalStages(stages),
    technicalIgnoredAt: stages.size > 0 ? (article.technicalIgnoredAt ?? now) : null,
  };
}

export function isTechnicalStageIgnored(article: TechnicalIgnoreSlice, stage: TechnicalStage): boolean {
  return parseIgnoredTechnicalStages(article).has(stage);
}

/** Prisma 条件：该阶段尚未被人工忽略（旧 technicalIgnoredAt 行按全阶段忽略）。 */
export function notIgnoredForTechnicalStage(stage: TechnicalStage): Prisma.ArticleWhereInput {
  return {
    OR: [
      { technicalIgnoredAt: null },
      {
        AND: [
          { technicalIgnoredStages: { not: '' } },
          { NOT: { technicalIgnoredStages: { contains: `|${stage}|` } } },
        ],
      },
    ],
  };
}

export function allTechnicalStagesIgnored(article: TechnicalIgnoreSlice): boolean {
  return parseIgnoredTechnicalStages(article).size === TECHNICAL_STAGES.length;
}
