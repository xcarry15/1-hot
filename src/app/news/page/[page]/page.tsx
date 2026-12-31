import type { Metadata } from 'next'
import { notFound, permanentRedirect } from 'next/navigation'
import PublicErrorState from '@/components/public-error-state'
import PublicNewsArchive from '@/components/public-news-archive'
import { loadPublicNewsArchive } from '@/lib/public-archive-loader'
import { parseArchivePageNumber } from '@/lib/public-archive-url'
import { PUBLIC_BROWSER_SITE_NAME, PUBLIC_SITE_NAME } from '@/lib/public-brand'
import { getPublicSiteUrl } from '@/lib/public-site'

export const dynamic = 'force-dynamic'

type Props = { params: Promise<{ page: string }> }

function pageTitle(page: number): string {
  return `资讯归档 · 第 ${page} 页 · ${PUBLIC_BROWSER_SITE_NAME}`
}

function pageDescription(page: number): string {
  return `按时间浏览全部公开行业资讯，第 ${page} 页，支持分类筛选与分页阅读。`
}

function notFoundMetadata(): Metadata {
  return { title: `页面不存在 · ${PUBLIC_BROWSER_SITE_NAME}`, robots: { index: false, follow: true } }
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { page: rawPage } = await params
  const page = parseArchivePageNumber(rawPage)
  if (!page) return notFoundMetadata()
  if (page === 1) {
    return {
      title: `资讯归档 · ${PUBLIC_BROWSER_SITE_NAME}`,
      description: '按时间浏览全部公开行业资讯，并按分类筛选和分页阅读。',
      alternates: { canonical: '/news' },
      robots: { index: true, follow: true },
    }
  }
  try {
    const { data } = await loadPublicNewsArchive(null, page)
    if (data.items.length === 0) return notFoundMetadata()
  } catch {
    return notFoundMetadata()
  }
  const canonical = `/news/page/${page}`
  const title = pageTitle(page)
  const description = pageDescription(page)
  return {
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
}

export default async function PublicNewsArchivePaginatedPage({ params }: Props) {
  const { page: rawPage } = await params
  const page = parseArchivePageNumber(rawPage)
  if (!page) notFound()
  if (page === 1) permanentRedirect('/news')

  let loaded
  try {
    loaded = await loadPublicNewsArchive(null, page)
  } catch {
    return <PublicErrorState />
  }
  if (loaded.data.items.length === 0) notFound()

  return (
    <PublicNewsArchive
      page={page}
      category={null}
      items={loaded.data.items}
      hasMore={loaded.data.hasMore}
      categories={loaded.categories}
    />
  )
}
