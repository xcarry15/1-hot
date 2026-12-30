import { NextResponse, type NextRequest } from 'next/server';
import { requireAdminAuth } from '@/lib/require-admin-auth';
import { apiError } from '@/lib/api-helpers';
import { loadSiteValueBacktest, normalizeSiteValueDays } from '@/lib/site-selection/service';

/** 管理端按需历史回测；范围限定近 1-60 天，不进入定时任务。 */
export async function GET(request: Request) {
  const denied = requireAdminAuth(request as NextRequest);
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const days = normalizeSiteValueDays(url.searchParams.get('days'), [7, 30, 60]);
    const response = NextResponse.json(await loadSiteValueBacktest({ days }));
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error: unknown) {
    return apiError(error, '选址价值回测失败');
  }
}
