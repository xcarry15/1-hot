import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TOOL_ACCESS_REMEMBER_MS,
  hashToolAccessPassword,
  issueToolAccessToken,
  verifyToolAccessPassword,
  verifyToolAccessToken,
} from '@/lib/tool-access';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('工具入口密码哈希与验证凭证', () => {
  it('使用随机盐 scrypt 哈希，不保存明文且可校验正确/错误密码', async () => {
    const plain = 'secret-1234';
    const hashA = await hashToolAccessPassword(plain);
    const hashB = await hashToolAccessPassword(plain);

    expect(hashA).not.toContain(plain);
    expect(hashA.startsWith('scrypt-v1$')).toBe(true);
    expect(hashA).not.toBe(hashB);
    await expect(verifyToolAccessPassword(plain, hashA)).resolves.toBe(true);
    await expect(verifyToolAccessPassword('wrong-password', hashA)).resolves.toBe(false);
    await expect(verifyToolAccessPassword(plain, 'plain-text')).resolves.toBe(false);
    await expect(verifyToolAccessPassword(plain, 'scrypt-v1$bad$bad')).resolves.toBe(false);
  });

  it('记住 7 天凭证按工具/版本/当前哈希隔离，篡改/过期/跨密钥均失效', async () => {
    vi.stubEnv('TOOL_ACCESS_SECRET', 'project-secret-a');
    const now = Date.parse('2026-12-29T00:00:00Z');
    const hashA = 'scrypt-v1$salt-a$hash-a';
    const hashB = 'scrypt-v1$salt-b$hash-b';
    const issued = issueToolAccessToken('tool-a', 2, hashA, now);

    expect(issued.expiresAt).toBe(now + TOOL_ACCESS_REMEMBER_MS);
    expect(issued.token).not.toContain(hashA);
    expect(verifyToolAccessToken(issued.token, 'tool-a', 2, hashA, now + 1000)).toBe(true);
    expect(verifyToolAccessToken(issued.token, 'tool-b', 2, hashA, now + 1000)).toBe(false);
    expect(verifyToolAccessToken(issued.token, 'tool-a', 3, hashA, now + 1000)).toBe(false);
    // 同 ID、同密码版本但哈希不同（如恢复/重置场景）也必须拒绝旧凭证。
    expect(verifyToolAccessToken(issued.token, 'tool-a', 2, hashB, now + 1000)).toBe(false);
    expect(verifyToolAccessToken(issued.token, 'tool-a', 2, hashA, issued.expiresAt)).toBe(false);
    expect(verifyToolAccessToken(`${issued.token}x`, 'tool-a', 2, hashA, now + 1000)).toBe(false);

    vi.stubEnv('TOOL_ACCESS_SECRET', 'project-secret-b');
    expect(verifyToolAccessToken(issued.token, 'tool-a', 2, hashA, now + 1000)).toBe(false);
  });
});
