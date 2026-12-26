import type { JobStatus } from '@prisma/client';

export const ALL_JOB_STATUSES = ['queued', 'running', 'cancel_requested', 'succeeded', 'failed', 'cancelled', 'completed'] as const satisfies readonly JobStatus[];
export const ACTIVE_JOB_STATUSES = ['running', 'cancel_requested'] as const satisfies readonly JobStatus[];
export const TERMINAL_JOB_STATUSES = ['succeeded', 'completed', 'failed', 'cancelled'] as const satisfies readonly JobStatus[];
export const CLAIMABLE_JOB_STATUSES = ['queued'] as const satisfies readonly JobStatus[];
export const CANCELLED_JOB_STATUSES: readonly JobStatus[] = ['cancel_requested', 'cancelled'];

/** 仅 succeeded 是新流程成功终态；历史 completed 只作只读兼容。 */
export function isSucceededJobStatus(status: string): boolean {
  return status === 'succeeded' || status === 'completed';
}

export function parseJobStatus(value: string | null): JobStatus | undefined {
  return value && ALL_JOB_STATUSES.includes(value as JobStatus) ? value as JobStatus : undefined;
}
