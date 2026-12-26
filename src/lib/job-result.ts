/** 带版本的任务结果契约：读取端兼容旧形状，写入端附加 schemaVersion。 */
export const JOB_RESULT_SCHEMA_VERSION = 1;

export function withJobResultSchema<T extends Record<string, unknown>>(result: T): T & { schemaVersion: number } {
  return { schemaVersion: JOB_RESULT_SCHEMA_VERSION, ...result };
}

export function parseJobResult(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return { schemaVersion: 0 };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { schemaVersion: 0 };
    const record = parsed as Record<string, unknown>;
    return {
      ...record,
      schemaVersion: typeof record.schemaVersion === 'number' ? record.schemaVersion : 0,
    };
  } catch {
    return { schemaVersion: 0 };
  }
}

export function runtimeSourceIdsFromJob(result: Record<string, unknown>): string[] {
  const raw = result.sourceIds;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((value): value is string => typeof value === 'string' && value.length > 0))];
}
