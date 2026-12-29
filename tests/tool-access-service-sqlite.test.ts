import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/db');
vi.mock('next/cache', async (original) => ({
  ...await original<typeof import('next/cache')>(),
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (loader: () => unknown) => loader,
}));

const projectRoot = path.resolve(__dirname, '..');
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'hot-tool-access-sqlite-'));
const databaseUrl = `file:${path.join(temporaryDirectory, 'tool-access.db')}`;
let db: PrismaClient;
let hashToolAccessPassword: typeof import('@/lib/tool-access').hashToolAccessPassword;
let unlockToolDirectoryItem: typeof import('@/lib/tool-access-service').unlockToolDirectoryItem;
let resetToolUnlockFailuresForTests: typeof import('@/lib/tool-access-service').resetToolUnlockFailuresForTests;
let updateToolDirectoryItem: typeof import('@/lib/tool-directory-service').updateToolDirectoryItem;
let archiveToolDirectoryItem: typeof import('@/lib/tool-directory-service').archiveToolDirectoryItem;
let getPublicToolCategories: typeof import('@/lib/tool-directory-service').getPublicToolCategories;
let listToolDirectory: typeof import('@/lib/tool-directory-service').listToolDirectory;
let getToolDirectorySnapshot: typeof import('@/lib/tool-directory-service').getToolDirectorySnapshot;
let replaceToolDirectorySnapshotInTransaction: typeof import('@/lib/tool-directory-service').replaceToolDirectorySnapshotInTransaction;
let unlockRoute: typeof import('@/app/api/public/tools/[id]/unlock/route').POST;

beforeAll(async () => {
  execFileSync(process.execPath, [path.join(projectRoot, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: projectRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
    timeout: 60_000,
  });
  vi.stubEnv('DATABASE_URL', databaseUrl);
  vi.stubEnv('API_TOKEN', '');
  ({ db } = await import('@/lib/db'));
  ({ hashToolAccessPassword } = await import('@/lib/tool-access'));
  ({ unlockToolDirectoryItem, resetToolUnlockFailuresForTests } = await import('@/lib/tool-access-service'));
  const directoryService = await import('@/lib/tool-directory-service');
  updateToolDirectoryItem = directoryService.updateToolDirectoryItem;
  archiveToolDirectoryItem = directoryService.archiveToolDirectoryItem;
  getPublicToolCategories = directoryService.getPublicToolCategories;
  listToolDirectory = directoryService.listToolDirectory;
  getToolDirectorySnapshot = directoryService.getToolDirectorySnapshot;
  replaceToolDirectorySnapshotInTransaction = directoryService.replaceToolDirectorySnapshotInTransaction;
  ({ POST: unlockRoute } = await import('@/app/api/public/tools/[id]/unlock/route'));
}, 90_000);

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  resetToolUnlockFailuresForTests();
  await db.toolDirectoryItem.deleteMany();
  await db.toolDirectoryCategory.deleteMany();
  await db.toolDirectoryCategory.create({ data: { id: 'cat-a', name: '分类甲', sortOrder: 0 } });
});

async function seedProtectedTool(id = 'tool-protected', password = 'secret-1234', href = 'https://secret.example/path?token=abc') {
  const accessPasswordHash = await hashToolAccessPassword(password);
  await db.toolDirectoryItem.create({
    data: {
      id,
      name: '受保护工具',
      description: '需要入口密码',
      category: 'cat-a',
      href,
      icon: 'store',
      status: 'active',
      tags: '[]',
      sortOrder: 0,
      accessPasswordHash,
      accessPasswordVersion: 1,
    },
  });
  return accessPasswordHash;
}

describe('工具入口密码服务真实 SQLite 边界', () => {
  it('公开数据与管理员 DTO 不泄露真实链接和密码哈希；普通工具保持原链接', async () => {
    await seedProtectedTool();
    await db.toolDirectoryItem.create({
      data: {
        id: 'tool-public',
        name: '公开工具',
        description: '普通工具',
        category: 'cat-a',
        href: 'https://public.example/tool',
        icon: 'map-pin',
        status: 'active',
        tags: '[]',
        sortOrder: 1,
      },
    });

    const [category] = await getPublicToolCategories();
    const protectedPublic = category.tools.find((tool) => tool.id === 'tool-protected');
    const publicTool = category.tools.find((tool) => tool.id === 'tool-public');
    expect(protectedPublic).toMatchObject({ href: null, requiresPassword: true });
    expect(publicTool).toMatchObject({ href: 'https://public.example/tool', requiresPassword: false });
    const publicJson = JSON.stringify(category);
    expect(publicJson).not.toContain('secret.example');
    expect(publicJson).not.toContain('scrypt-v1');

    const adminTools = await listToolDirectory(true);
    const adminProtected = adminTools.find((tool) => tool.id === 'tool-protected');
    expect(adminProtected).toMatchObject({ href: 'https://secret.example/path?token=abc', hasPassword: true });
    expect(JSON.stringify(adminTools)).not.toContain('accessPasswordHash');
    expect(JSON.stringify(adminTools)).not.toContain('scrypt-v1');

    const snapshot = await getToolDirectorySnapshot();
    expect(JSON.stringify(snapshot)).not.toContain('scrypt-v1');
    expect(snapshot.tools.find((tool) => tool.id === 'tool-protected')?.requiresPassword).toBe(true);
  });

  it('错误密码限错，正确密码返回链接，记住凭证跨工具/改密隔离', async () => {
    await seedProtectedTool('tool-a');
    await seedProtectedTool('tool-b', 'other-pass-99', 'https://other.example/private');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(unlockToolDirectoryItem({
        id: 'tool-a',
        clientKey: 'ip-a',
        password: 'wrong-password',
      })).rejects.toMatchObject({ status: 401, message: '入口密码错误' });
    }
    await expect(unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-a',
      password: 'secret-1234',
    })).rejects.toMatchObject({ status: 429 });
    await expect(unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'another-ip',
      password: 'secret-1234',
      remember: true,
    })).resolves.toMatchObject({ href: 'https://secret.example/path?token=abc', token: expect.any(String) });

    const remembered = await unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-c',
      password: 'secret-1234',
      remember: true,
    });
    expect(remembered.token).toBeTruthy();

    const withoutRemember = await unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-c',
      password: 'secret-1234',
      remember: false,
    });
    expect(withoutRemember.token).toBeUndefined();

    await expect(unlockToolDirectoryItem({
      id: 'tool-b',
      clientKey: 'ip-c',
      token: remembered.token,
    })).rejects.toMatchObject({ status: 401 });
    await expect(unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-c',
      token: remembered.token,
    })).resolves.toMatchObject({ href: 'https://secret.example/path?token=abc' });

    // 普通编辑保留原密码与凭证
    await updateToolDirectoryItem('tool-a', { name: '仅改名工具' });
    await expect(unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-c',
      token: remembered.token,
    })).resolves.toMatchObject({ href: 'https://secret.example/path?token=abc' });

    // 改密后旧凭证失效
    await updateToolDirectoryItem('tool-a', { accessPassword: 'new-pass-5678' });
    await expect(unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-c',
      token: remembered.token,
    })).rejects.toMatchObject({ status: 401 });
    await expect(unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-c',
      password: 'new-pass-5678',
    })).resolves.toMatchObject({ href: 'https://secret.example/path?token=abc' });

    // 取消密码后恢复普通工具，旧凭证和验证接口都不可用于受保护入口
    await updateToolDirectoryItem('tool-a', { accessPassword: null });
    const [category] = await getPublicToolCategories();
    expect(category.tools.find((tool) => tool.id === 'tool-a')).toMatchObject({
      href: 'https://secret.example/path?token=abc',
      requiresPassword: false,
    });
    await expect(unlockToolDirectoryItem({
      id: 'tool-a',
      clientKey: 'ip-c',
      token: remembered.token,
    })).rejects.toMatchObject({ status: 404 });
  });

  it('备份快照只恢复受保护标记：同 ID 保留原哈希，新锁定条目不会意外公开', async () => {
    const originalHash = await seedProtectedTool('tool-protected');
    const baseTool = {
      name: '工具',
      description: '工具简介',
      category: 'cat-a',
      icon: 'store' as const,
      status: 'active' as const,
      tags: [],
      sortOrder: 0,
      archivedAt: null,
    };
    await db.$transaction((tx) => replaceToolDirectorySnapshotInTransaction(tx, {
      categories: [{ id: 'cat-a', name: '分类甲', sortOrder: 0, hidden: false }],
      tools: [
        { ...baseTool, id: 'tool-protected', href: 'https://secret.example/path?token=abc', requiresPassword: true },
        { ...baseTool, id: 'tool-new-locked', name: '新锁定工具', href: 'https://new.example/private', requiresPassword: true, sortOrder: 1 },
        { ...baseTool, id: 'tool-public', name: '公开工具', href: 'https://public.example/tool', sortOrder: 2 },
      ],
    }));

    const preserved = await db.toolDirectoryItem.findUniqueOrThrow({ where: { id: 'tool-protected' } });
    expect(preserved.accessPasswordHash).toBe(originalHash);
    expect(preserved.accessPasswordVersion).toBe(1);
    const newlyLocked = await db.toolDirectoryItem.findUniqueOrThrow({ where: { id: 'tool-new-locked' } });
    expect(newlyLocked.accessPasswordHash?.startsWith('scrypt-v1$')).toBe(true);
    expect(newlyLocked.accessPasswordHash).not.toContain('private');
    await expect(unlockToolDirectoryItem({
      id: 'tool-new-locked',
      clientKey: 'ip-restore',
      password: 'any-password',
    })).rejects.toMatchObject({ status: 401 });
    const publicRow = await db.toolDirectoryItem.findUniqueOrThrow({ where: { id: 'tool-public' } });
    expect(publicRow.accessPasswordHash).toBeNull();
    const [category] = await getPublicToolCategories();
    expect(category.tools.find((tool) => tool.id === 'tool-new-locked')).toMatchObject({
      href: null,
      requiresPassword: true,
    });
  });

  it('同 ID 同密码版本但哈希不同时旧凭证被拒绝', async () => {
    await seedProtectedTool('tool-hash');
    const remembered = await unlockToolDirectoryItem({
      id: 'tool-hash',
      clientKey: 'ip-hash',
      password: 'secret-1234',
      remember: true,
    });
    expect(remembered.token).toBeTruthy();

    await db.toolDirectoryItem.update({
      where: { id: 'tool-hash' },
      data: {
        accessPasswordHash: await hashToolAccessPassword('replaced-pass'),
        accessPasswordVersion: 1,
      },
    });

    await expect(unlockToolDirectoryItem({
      id: 'tool-hash',
      clientKey: 'ip-hash',
      token: remembered.token,
    })).rejects.toMatchObject({ status: 401 });
    await expect(unlockToolDirectoryItem({
      id: 'tool-hash',
      clientKey: 'ip-hash',
      password: 'secret-1234',
    })).rejects.toMatchObject({ status: 401 });
    await expect(unlockToolDirectoryItem({
      id: 'tool-hash',
      clientKey: 'ip-hash',
      password: 'replaced-pass',
    })).resolves.toMatchObject({ href: 'https://secret.example/path?token=abc' });
  });

  it('下架受保护工具后密码与记住凭证均拒绝', async () => {
    await seedProtectedTool();
    const remembered = await unlockToolDirectoryItem({
      id: 'tool-protected',
      clientKey: 'ip-archive',
      password: 'secret-1234',
      remember: true,
    });
    await archiveToolDirectoryItem('tool-protected');
    await expect(unlockToolDirectoryItem({
      id: 'tool-protected',
      clientKey: 'ip-archive',
      password: 'secret-1234',
    })).rejects.toMatchObject({ status: 404 });
    await expect(unlockToolDirectoryItem({
      id: 'tool-protected',
      clientKey: 'ip-archive',
      token: remembered.token,
    })).rejects.toMatchObject({ status: 404 });
  });

  it('验证路由校验请求并返回 no-store，验证前不泄露链接和哈希', async () => {
    const storedHash = await seedProtectedTool();
    const makeRequest = (body: unknown, ip = 'route-ip') => new Request('http://localhost/api/public/tools/tool-protected/unlock', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': ip },
      body: JSON.stringify(body),
    });
    const context = { params: Promise.resolve({ id: 'tool-protected' }) };

    const missingType = await unlockRoute(new Request('http://localhost/api/public/tools/tool-protected/unlock', {
      method: 'POST',
      body: JSON.stringify({ password: 'secret-1234' }),
    }), context);
    expect(missingType.status).toBe(403);

    const wrong = await unlockRoute(makeRequest({ password: 'wrong-password' }), context);
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('cache-control')).toBe('no-store');
    const wrongText = await wrong.text();
    expect(wrongText).toContain('入口密码错误');
    expect(wrongText).not.toContain('secret.example');
    expect(wrongText).not.toContain(storedHash);
    expect(wrongText).not.toContain('scrypt-v1');

    const correct = await unlockRoute(makeRequest({ password: 'secret-1234', remember: true }), context);
    expect(correct.status).toBe(200);
    expect(correct.headers.get('cache-control')).toBe('no-store');
    const payload = await correct.json();
    expect(payload).toMatchObject({ href: 'https://secret.example/path?token=abc', token: expect.any(String) });
    expect(JSON.stringify(payload)).not.toContain(storedHash);
    expect(JSON.stringify(payload)).not.toContain('secret-1234');

    const tokenResponse = await unlockRoute(makeRequest({ token: payload.token }), context);
    expect(tokenResponse.status).toBe(200);
    await expect(tokenResponse.json()).resolves.toEqual({ href: 'https://secret.example/path?token=abc' });
  });
});
