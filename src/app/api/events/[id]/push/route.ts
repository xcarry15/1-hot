import { requireAdminAuth } from '@/lib/require-admin-auth';
import { NextResponse, type NextRequest } from 'next/server';
import { apiError } from '@/lib/api-helpers';
import { runExclusiveMutation } from '@/lib/mutation-guard';
import { pushEventToFeishu } from '@/lib/push/delivery';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = request ? requireAdminAuth(request as NextRequest) : null;
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const body = await request.json().catch(() => ({}));
    const mode = body.mode === 'repush' ? 'repush' : body.mode === 'manual' ? 'manual' : null;
    if (!mode) return NextResponse.json({ error: '推送模式无效' }, { status: 400 });
    const confirmRisk = body.confirmRisk === true;
    const confirmUnknown = body.confirmUnknown === true;
    const targetIds = Array.isArray(body.targetIds)
      ? body.targetIds.filter((value: unknown): value is string => typeof value === 'string' && value.length > 0).slice(0, 50)
      : undefined;
    const error = mode === 'repush' && !confirmRisk
      ? '完整重新推送会再次发送已成功目标，需要显式确认'
        : null;
    if (error) return NextResponse.json({ error }, { status: 400 });
    const result = await runExclusiveMutation(
      mode === 'repush' ? '完整重新推送事件' : '人工强制推送事件',
      () => pushEventToFeishu(id, mode === 'repush' ? 'repush_all' : 'manual_force', undefined, {
        confirmRisk,
        confirmUnknown,
        actor: 'admin',
        reason: mode === 'repush' ? 'manual_repush_all' : 'manual_force_push',
        targetIds,
      }),
    );
    return NextResponse.json(result, { status: result.status === 'failed' ? 409 : 200 });
  } catch (error) {
    return apiError(error, '事件推送失败');
  }
}
