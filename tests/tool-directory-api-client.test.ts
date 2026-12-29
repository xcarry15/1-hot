import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  archiveToolDirectoryItem,
  deleteToolDirectoryItem,
} from '@/features/tool-directory-api.client';

const tool = {
  id: 'tool-1',
  name: '示例工具',
  description: '工具简介',
  category: 'business-support',
  href: 'https://example.com/tool',
  icon: 'store',
  status: 'active',
  tags: [],
  sortOrder: 0,
  archivedAt: null,
  createdAt: '2026-08-08T00:00:00.000Z',
  updatedAt: '2026-08-08T00:00:00.000Z',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('工具目录客户端接口', () => {
  it('下架继续使用旧 DELETE /api/tools/[id]', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ...tool, archivedAt: '2026-08-08T02:00:00.000Z' }), { status: 200 }),
    );

    await archiveToolDirectoryItem('tool-1');

    expect(fetchMock).toHaveBeenCalledWith('/api/tools/tool-1', expect.objectContaining({ method: 'DELETE' }));
  });

  it('永久删除使用独立 DELETE /api/tools/[id]/permanent', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(tool), { status: 200 }),
    );

    await deleteToolDirectoryItem('tool-1');

    expect(fetchMock).toHaveBeenCalledWith('/api/tools/tool-1/permanent', expect.objectContaining({ method: 'DELETE' }));
  });
});
