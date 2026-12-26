import { requireAdminAuth } from '@/lib/require-admin-auth';
import { NextResponse, type NextRequest } from 'next/server';
import { apiError } from '@/lib/api-helpers';
import { runExclusiveMutation } from '@/lib/mutation-guard';
import { setLowConfidenceDisposition } from '@/lib/article-review-service';
import { confirmClusterReview } from '@/lib/event-service';
import { restoreArticleIdentityFromSnapshot } from '@/lib/article-identity-recovery';

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = request ? requireAdminAuth(request as NextRequest) : null;
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const body = await request.json().catch(() => ({}));
    const kind = body.kind;
    const action = body.action;
    if (kind === 'low_confidence' && (action === 'confirm' || action === 'ignore')) {
      const updated = await runExclusiveMutation('低置信人工处置', () =>
        setLowConfidenceDisposition(id, action),
      );
      return updated
        ? NextResponse.json({ ok: true })
        : NextResponse.json({ error: '文章不属于可处置的低置信队列' }, { status: 400 });
    }
    if (kind === 'cluster_review' && (action === 'confirm_independent' || action === 'confirm_existing')) {
      const targetEventId = typeof body.targetEventId === 'string' ? body.targetEventId : undefined;
      if (action === 'confirm_existing' && !targetEventId) {
        return NextResponse.json({ error: '确认归入已有事件需要 targetEventId' }, { status: 400 });
      }
      const updated = await runExclusiveMutation('聚类复核确认', () =>
        confirmClusterReview(id, action === 'confirm_existing' ? targetEventId : undefined),
      );
      return updated
        ? NextResponse.json({ ok: true })
        : NextResponse.json({ error: '文章不是待复核成员或目标事件无效' }, { status: 400 });
    }
    if (kind === 'identity' && action === 'restore') {
      const updated = await runExclusiveMutation('从AI快照恢复事件身份', () =>
        restoreArticleIdentityFromSnapshot(id),
      );
      return updated
        ? NextResponse.json({ ok: true })
        : NextResponse.json({ error: 'AI 快照缺少完整事件身份' }, { status: 400 });
    }
    return NextResponse.json({ error: 'kind 或 action 无效' }, { status: 400 });
  } catch (error) {
    return apiError(error, '文章复核操作失败');
  }
}
