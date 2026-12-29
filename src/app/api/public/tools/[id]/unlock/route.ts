import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createFixedWindowRateLimiter, getTrustedClientKey } from '@/lib/fixed-window-rate-limit';
import { ToolAccessError, unlockToolDirectoryItem } from '@/lib/tool-access-service';

const enforceUnlockRateLimit = createFixedWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
  maxEntries: 5_000,
  errorMessage: '请求过于频繁，请稍后再试',
});

const bodySchema = z.object({
  password: z.string().trim().min(1, '请输入入口密码').max(128, '入口密码不能超过 128 个字符').optional(),
  token: z.string().trim().min(1, '验证凭证无效').max(512, '验证凭证无效').optional(),
  remember: z.boolean().optional(),
}).strict().refine((value) => Boolean(value.password || value.token), '请输入入口密码');

function noStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (
    !request.headers.get('content-type')?.toLowerCase().startsWith('application/json')
    || request.headers.get('sec-fetch-site') === 'cross-site'
  ) {
    return noStore(NextResponse.json({ error: '非法请求' }, { status: 403 }));
  }
  const limited = enforceUnlockRateLimit(request);
  if (limited) return noStore(limited);
  if (Number(request.headers.get('content-length') || 0) > 4096) {
    return noStore(NextResponse.json({ error: '请求内容过大' }, { status: 413 }));
  }
  const reader = request.body?.getReader();
  if (!reader) return noStore(NextResponse.json({ error: '请求内容无效' }, { status: 400 }));
  let text = '';
  const decoder = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > 4096) {
      await reader.cancel();
      return noStore(NextResponse.json({ error: '请求内容过大' }, { status: 413 }));
    }
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch {
    return noStore(NextResponse.json({ error: '请求内容无效' }, { status: 400 }));
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return noStore(NextResponse.json({ error: parsed.error.issues[0]?.message || '请求参数无效' }, { status: 400 }));
  }
  try {
    const { id } = await params;
    const result = await unlockToolDirectoryItem({
      id,
      clientKey: getTrustedClientKey(request),
      ...parsed.data,
    });
    return noStore(NextResponse.json(result));
  } catch (error: unknown) {
    if (error instanceof ToolAccessError) {
      const response = NextResponse.json({ error: error.message }, { status: error.status });
      if (error.retryAfterSeconds) response.headers.set('Retry-After', String(error.retryAfterSeconds));
      return noStore(response);
    }
    console.error('[tools] unlock failed:', error);
    return noStore(NextResponse.json({ error: '验证失败，请稍后重试' }, { status: 503 }));
  }
}
