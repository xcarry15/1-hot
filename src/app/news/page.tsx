import type { Metadata } from 'next'
import PublicErrorState from '@/components/public-error-state'
import PublicNewsArchive from '@/components/public-news-archive'
import { loadPublicNewsArchive } from '@/lib/public-archive-loader'
import { PUBLIC_BROWSER_SITE_NAME, PUBLIC_SITE_NAME } from '@/lib/public-brand'
import { getPublicSiteUrl } from '@/lib/public-site'

export const dynamic = 'force-dynamic'

const canonical = '/news'
const title = `资讯归档 · ${PUBLIC_BROWSER_SITE_NAME}`
const description = '按时间浏览全部公开行业资讯，并按分类筛选和分页阅读。'

export const metadata: Metadata = {
  title,
  description,
  alternates: { canonical },
  robots: { index: true, follow: true },
  openGraph: {
    type: 'website',
    url: new URL(canonical, getPublicSiteUrl()).toString(),
    title,
    description,
    siteName: PUBLIC_SITE_NAME,
  },
}

export default async function PublicNewsArchivePage() {
  let loaded
  try {
    loaded = await loadPublicNewsArchive(null, 1)
  } catch {
    return <PublicErrorState />
  }
  return (
    <PublicNewsArchive
      page={1}
      category={null}
      items={loaded.data.items}
      hasMore={loaded.data.hasMore}
      categories={loaded.categories}
    />
  )
}
