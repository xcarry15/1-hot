import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/db');
vi.mock('next/cache', async (original) => ({
  ...await original<typeof import('next/cache')>(), revalidatePath: vi.fn(), revalidateTag: vi.fn(),
}));

const projectRoot = path.resolve(__dirname, '..');
const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'hot-tool-delete-sqlite-'));
const databaseUrl = `file:${path.join(temporaryDirectory, 'tools.db')}`;
let db: PrismaClient;
let deleteToolDirectoryItem: typeof import('@/lib/tool-directory-service').deleteToolDirectoryItem;
let listToolDirectory: typeof import('@/lib/tool-directory-service').listToolDirectory;
let getVisitAnalyticsReport: typeof import('@/lib/visit-analytics-report-service').getVisitAnalyticsReport;
let deleteToolPermanentRoute: typeof import('@/app/api/tools/[id]/permanent/route').DELETE;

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
  ({ deleteToolDirectoryItem, listToolDirectory } = await import('@/lib/tool-directory-service'));
  ({ getVisitAnalyticsReport } = await import('@/lib/visit-analytics-report-service'));
  ({ DELETE: deleteToolPermanentRoute } = await import('@/app/api/tools/[id]/permanent/route'));
}, 90_000);

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(temporaryDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.visitToolDaily.deleteMany();
  await db.visitEvent.deleteMany();
  await db.visitSession.deleteMany();
  await db.toolDirectoryItem.deleteMany();
  await db.toolDirectoryCategory.deleteMany();
});

async function seedDirectory() {
  await db.toolDirectoryCategory.createMany({
    data: [
      { id: 'cat-a', name: '分类甲', sortOrder: 0 },
      { id: 'cat-b', name: '分类乙', sortOrder: 1 },
    ],
  });
  await db.toolDirectoryItem.createMany({
    data: [
      {
        id: 'tool-delete',
        name: '待删工具',
        description: '待删除的合成工具',
        category: 'cat-a',
        href: 'https://example.com/delete',
        icon: 'store',
        status: 'active',
        tags: '[]',
        sortOrder: 0,
      },
      {
        id: 'tool-keep',
        name: '保留工具',
        description: '相邻工具',
        category: 'cat-a',
        href: 'https://example.com/keep',
        icon: 'map-pin',
        status: 'active',
        tags: '["free"]',
        sortOrder: 1,
      },
    ],
  });
  await db.visitToolDaily.createMany({
    data: [
      { dateKey: '2026-11-08', toolId: 'tool-delete', toolName: '待删工具', clicks: 4 },
      { dateKey: '2026-11-09', toolId: 'tool-delete', toolName: '待删工具', clicks: 6 },
      { dateKey: '2026-11-09', toolId: 'tool-keep', toolName: '保留工具', clicks: 2 },
    ],
  });
}

describe('工具目录永久删除真实 SQLite 边界', () => {
  it('删除接口持久删除目标工具，保留历史点击统计、名称快照与其他记录', async () => {
    await seedDirectory();

    const response = await deleteToolPermanentRoute(
      new NextRequest('http://localhost/api/tools/tool-delete/permanent', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'tool-delete' }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ id: 'tool-delete', name: '待删工具' });

    expect(await db.toolDirectoryItem.findUnique({ where: { id: 'tool-delete' } })).toBeNull();
    expect((await listToolDirectory(true)).map((tool) => tool.id)).toEqual(['tool-keep']);
    expect((await db.toolDirectoryCategory.findMany({ orderBy: { id: 'asc' } })).map((category) => category.id))
      .toEqual(['cat-a', 'cat-b']);

    const clicks = await db.visitToolDaily.findMany({ orderBy: [{ dateKey: 'asc' }, { toolId: 'asc' }] });
    expect(clicks).toHaveLength(3);
    expect(clicks.filter((row) => row.toolId === 'tool-delete').map((row) => row.clicks)).toEqual([4, 6]);
    expect(clicks.find((row) => row.toolId === 'tool-keep')?.clicks).toBe(2);

    const report = await getVisitAnalyticsReport('2026-11-08', '2026-11-09', 'off');
    expect(report.clicks).toBe(12);
    expect(report.tools).toEqual(expect.arrayContaining([
      { label: '待删工具', count: 10 },
      { label: '保留工具', count: 2 },
    ]));
  });

  it('重复删除同一工具返回不存在错误，且不误删其他记录', async () => {
    await seedDirectory();
    await deleteToolDirectoryItem('tool-delete');

    await expect(deleteToolDirectoryItem('tool-delete')).rejects.toMatchObject({ status: 404 });
    expect(await db.toolDirectoryItem.count()).toBe(1);
    expect(await db.visitToolDaily.count()).toBe(3);
  });
});
