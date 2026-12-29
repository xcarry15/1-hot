import { requireAdminAuth } from '@/lib/require-admin-auth';
import { NextResponse, type NextRequest } from 'next/server';
import { apiError } from '@/lib/api-helpers';
import { runExclusiveMutation } from '@/lib/mutation-guard';
import { deleteToolDirectoryItem } from '@/lib/tool-directory-service';

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = request ? requireAdminAuth(request as NextRequest) : null;
  if (denied) return denied;
  try {
    const { id } = await params;
    const item = await runExclusiveMutation('删除工具', () => deleteToolDirectoryItem(id));
    return NextResponse.json(item);
  } catch (error: unknown) {
    return apiError(error, '删除工具失败');
  }
}
