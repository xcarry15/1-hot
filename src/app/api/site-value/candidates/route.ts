import { NextResponse, type NextRequest } from 'next/server';
import { requireAdminAuth } from '@/lib/require-admin-auth';
import { apiError } from '@/lib/api-helpers';
import { loadSiteValueCandidates, normalizeSiteValueDays } from '@/lib/site-selection/service';

/** 管理端按需人工补推候选；只读取近期公开未推送 Event，不写库、不直接推送。 */
export async function GET(request: Request) {
  const denied = requireAdminAuth(request as NextRequest);
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const days = normalizeSiteValueDays(url.searchParams.get('days'), [7, 30, 60]);
    const response = NextResponse.json(await loadSiteValueCandidates({ days, limit: url.searchParams.get('limit') }));
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error: unknown) {
    return apiError(error, '选址价值候选读取失败');
  }
}
