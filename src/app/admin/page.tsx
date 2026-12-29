import AdminShell from '@/components/admin-shell'
import { readAppReleaseLabel } from '@/lib/app-release'

type SearchParams = Record<string, string | string[] | undefined>

function first(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? ''
}

export default async function AdminPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const [params, releaseLabel] = await Promise.all([searchParams, readAppReleaseLabel()])
  const tab = first(params.tab)
  const initialTab = tab === 'settings' && !first(params.articleId) && !first(params.detail) ? 'settings' : 'crawl-log'
  return <AdminShell initialTab={initialTab} releaseLabel={releaseLabel} />
}
