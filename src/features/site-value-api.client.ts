import { requestJson } from '@/lib/request-json.client';
import type { SiteValueBacktestResult, SiteValueCandidateResult } from '@/contracts/site-selection';

export function fetchSiteValueBacktest(days: 7 | 30 | 60, signal?: AbortSignal): Promise<SiteValueBacktestResult> {
  return requestJson<SiteValueBacktestResult>('GET', `/api/site-value/backtest?days=${days}`, { signal });
}

export function fetchSiteValueCandidates(
  options: { days?: 7 | 30 | 60; limit?: number } = {},
  signal?: AbortSignal,
): Promise<SiteValueCandidateResult> {
  const query = new URLSearchParams();
  if (options.days) query.set('days', String(options.days));
  if (options.limit) query.set('limit', String(options.limit));
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return requestJson<SiteValueCandidateResult>('GET', `/api/site-value/candidates${suffix}`, { signal });
}
