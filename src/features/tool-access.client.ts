'use client';

import { requestJson } from '@/lib/request-json.client';

export interface ToolUnlockResponse {
  href: string;
  token?: string;
  expiresAt?: number;
}

export interface ToolUnlockInput {
  password?: string;
  token?: string;
  remember?: boolean;
}

export async function unlockToolDirectoryItem(
  id: string,
  input: ToolUnlockInput,
  signal?: AbortSignal,
): Promise<ToolUnlockResponse> {
  return requestJson<ToolUnlockResponse>(
    'POST',
    `/api/public/tools/${encodeURIComponent(id)}/unlock`,
    { body: input, signal },
  );
}

const STORAGE_PREFIX = 'hot_tool_access_v1:';

export function readToolAccessToken(toolId: string): string | null {
  try {
    const value = localStorage.getItem(`${STORAGE_PREFIX}${toolId}`);
    return value && value.length <= 512 ? value : null;
  } catch {
    return null;
  }
}

export function writeToolAccessToken(toolId: string, token: string): void {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${toolId}`, token);
  } catch {
    // 浏览器禁用存储时退化为每次验证，不影响验证本身。
  }
}

export function clearToolAccessToken(toolId: string): void {
  try {
    localStorage.removeItem(`${STORAGE_PREFIX}${toolId}`);
  } catch {
    // ignore
  }
}
