/** 带版本的任务结果契约：读取端兼容旧形状，写入端附加 schemaVersion。 */
export const JOB_RESULT_SCHEMA_VERSION = 1;

export function withJobResultSchema<T extends Record<string, unknown>>(result: T): T & { schemaVersion: number } {
  return { schemaVersion: JOB_RESULT_SCHEMA_VERSION, ...result };
}

/** 统一 Job.result 解析：非法 JSON / 非对象返回 null；旧结果保留原形状。 */
export function parseJobResult(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function jobResultSchemaVersion(result: Record<string, unknown> | null | undefined): number {
  return typeof result?.schemaVersion === 'number' ? result.schemaVersion : 0;
}

export function runtimeSourceIdsFromJob(result: Record<string, unknown>): string[] {
  const raw = result.sourceIds;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((value): value is string => typeof value === 'string' && value.length > 0))];
}
