import { createHmac, timingSafeEqual } from 'node:crypto';
import { getPublicSiteUrl } from '@/lib/public-site';

export interface FeishuLinkContext {
  articleId: string;
  eventId: string | null;
  sourceId: string | null;
  url: string | null;
  version: 1 | 2;
}

function secret(): string | null {
  return process.env.SESSION_SECRET?.trim() || process.env.API_TOKEN?.trim() || null;
}

function signPayload(payload: string): string | null {
  const key = secret();
  return key ? createHmac('sha256', key).update(payload).digest('base64url') : null;
}

function signArticleId(articleId: string): string | null {
  return signPayload(`feishu-original-v1:${articleId}`);
}

function safeEqualSignature(signature: string | null, expected: string | null): boolean {
  return Boolean(
    signature
    && /^[a-zA-Z0-9_-]{43}$/.test(signature)
    && expected
    && timingSafeEqual(Buffer.from(signature), Buffer.from(expected)),
  );
}

/**
 * 新链接把发送时的 eventId/sourceId/original URL 固化在签名载荷中，
 * 文章后续换代表、移动、合并或删除都不改写发生时归属；旧 v1 链接继续可验证。
 */
export function buildFeishuOriginalUrl(
  articleId: string,
  originalUrl: string,
  context?: { eventId?: string | null; sourceId?: string | null },
): string {
  if (context?.eventId || context?.sourceId) {
    const payload = Buffer.from(JSON.stringify({
      v: 2,
      id: articleId,
      eventId: context.eventId ?? null,
      sourceId: context.sourceId ?? null,
      url: originalUrl,
    })).toString('base64url');
    const signature = signPayload(`feishu-original-v2:${payload}`);
    if (signature) {
      const url = new URL(`/go/feishu/${payload}`, getPublicSiteUrl());
      url.searchParams.set('sig', signature);
      return url.toString();
    }
  }
  const signature = signArticleId(articleId);
  if (!signature) return originalUrl;
  const url = new URL(`/go/feishu/${encodeURIComponent(articleId)}`, getPublicSiteUrl());
  url.searchParams.set('sig', signature);
  return url.toString();
}

export function decodeFeishuOriginalLink(token: string, signature: string | null): FeishuLinkContext | null {
  if (!signature) return null;
  // v2 token: base64url JSON，先验证签名再解析，避免伪造跳转/归属。
  try {
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.v === 2 && typeof parsed.id === 'string' && typeof parsed.url === 'string') {
        const expected = signPayload(`feishu-original-v2:${token}`);
        if (!safeEqualSignature(signature, expected)) return null;
        return {
          articleId: parsed.id,
          eventId: typeof parsed.eventId === 'string' ? parsed.eventId : null,
          sourceId: typeof parsed.sourceId === 'string' ? parsed.sourceId : null,
          url: parsed.url,
          version: 2,
        };
      }
    }
  } catch {
    // 继续按 v1 articleId token 处理。
  }
  const expected = signArticleId(token);
  if (!safeEqualSignature(signature, expected)) return null;
  return { articleId: token, eventId: null, sourceId: null, url: null, version: 1 };
}

export function verifyFeishuOriginalLink(articleId: string, signature: string | null): boolean {
  const decoded = decodeFeishuOriginalLink(articleId, signature);
  return decoded !== null && decoded.articleId === articleId;
}
