import { db } from '@/lib/db';
import { TOOL_DIRECTORY_STATUSES, isToolDirectoryLinkableStatus, type ToolDirectoryStatus } from '@/contracts/tool-directory';
import { publicToolHref } from '@/lib/tool-directory-schema';
import {
  issueToolAccessToken,
  verifyToolAccessPassword,
  verifyToolAccessToken,
} from '@/lib/tool-access';

export const TOOL_UNLOCK_MAX_FAILURES = 5;
export const TOOL_UNLOCK_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const MAX_FAILURE_ENTRIES = 5_000;

type FailureEntry = { count: number; resetAt: number };
const failures = new Map<string, FailureEntry>();

const statusSet = new Set<string>(TOOL_DIRECTORY_STATUSES);

export class ToolAccessError extends Error {
  readonly exposeToClient = true;

  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ToolAccessError';
  }
}

function failureKey(clientKey: string, toolId: string): string {
  return `${clientKey}\u0000${toolId}`;
}

function readRetryAfter(clientKey: string, toolId: string, now: number): number | null {
  const key = failureKey(clientKey, toolId);
  const entry = failures.get(key);
  if (!entry) return null;
  if (entry.resetAt <= now) {
    failures.delete(key);
    return null;
  }
  if (entry.count < TOOL_UNLOCK_MAX_FAILURES) return null;
  return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
}

function recordFailure(clientKey: string, toolId: string, now: number): void {
  const key = failureKey(clientKey, toolId);
  const current = failures.get(key);
  if (current && current.resetAt > now) {
    current.count += 1;
    return;
  }
  if (!current && failures.size >= MAX_FAILURE_ENTRIES) {
    for (const [entryKey, entry] of failures) {
      if (entry.resetAt <= now) failures.delete(entryKey);
    }
    if (failures.size >= MAX_FAILURE_ENTRIES) failures.delete(failures.keys().next().value as string);
  }
  failures.set(key, { count: 1, resetAt: now + TOOL_UNLOCK_FAILURE_WINDOW_MS });
}

function clearFailures(clientKey: string, toolId: string): void {
  failures.delete(failureKey(clientKey, toolId));
}

export function resetToolUnlockFailuresForTests(): void {
  failures.clear();
}

export interface ToolUnlockInput {
  id: string;
  clientKey: string;
  password?: string;
  token?: string;
  remember?: boolean;
}

export interface ToolUnlockResult {
  href: string;
  token?: string;
  expiresAt?: number;
}

export async function unlockToolDirectoryItem(input: ToolUnlockInput): Promise<ToolUnlockResult> {
  const item = await db.toolDirectoryItem.findUnique({
    where: { id: input.id },
    select: {
      id: true,
      status: true,
      href: true,
      archivedAt: true,
      accessPasswordHash: true,
      accessPasswordVersion: true,
    },
  });
  if (
    !item
    || item.archivedAt
    || !statusSet.has(item.status)
    || !isToolDirectoryLinkableStatus(item.status as ToolDirectoryStatus)
    || !item.accessPasswordHash
    || !item.href
  ) {
    throw new ToolAccessError(404, '工具不存在或已下架');
  }
  const href = publicToolHref.safeParse(item.href);
  if (!href.success) throw new ToolAccessError(404, '工具不存在或已下架');

  if (input.token) {
    if (!verifyToolAccessToken(input.token, item.id, item.accessPasswordVersion, item.accessPasswordHash)) {
      throw new ToolAccessError(401, '验证已过期或失效，请重新输入入口密码');
    }
    return { href: href.data };
  }

  const password = input.password?.trim() ?? '';
  if (!password) throw new ToolAccessError(400, '请输入入口密码');

  const now = Date.now();
  const retryAfter = readRetryAfter(input.clientKey, item.id, now);
  if (retryAfter !== null) {
    throw new ToolAccessError(429, '入口密码错误次数过多，请稍后再试', retryAfter);
  }
  const valid = await verifyToolAccessPassword(password, item.accessPasswordHash);
  if (!valid) {
    recordFailure(input.clientKey, item.id, now);
    throw new ToolAccessError(401, '入口密码错误');
  }
  clearFailures(input.clientKey, item.id);

  if (!input.remember) return { href: href.data };
  const issued = issueToolAccessToken(item.id, item.accessPasswordVersion, item.accessPasswordHash);
  return { href: href.data, token: issued.token, expiresAt: issued.expiresAt };
}
