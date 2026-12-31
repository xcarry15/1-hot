import type { Metadata } from 'next'
import { notFound, permanentRedirect } from 'next/navigation'
import PublicErrorState from '@/components/public-error-state'
import PublicNewsArchive from '@/components/public-news-archive'
import { loadPublicNewsArchive } from '@/lib/public-archive-loader'
import {
  archivePagePath,
  decodeArchiveCategoryParam,
  isUsableArchiveCategory,
  parseArchivePageNumber,
} from '@/lib/public-archive-url'
import { PUBLIC_BROWSER_SITE_NAME, PUBLIC_SITE_NAME } from '@/lib/public-brand'
import { getPublicSiteUrl } from '@/lib/public-site'

export const dynamic = 'force-dynamic'

type Props = { params: Promise<{ category: string; page: string }> }

function notFoundMetadata(): Metadata {
  return { title: `页面不存在 · ${PUBLIC_BROWSER_SITE_NAME}`, robots: { index: false, follow: true } }
}

// 页面树参数可能被 Next 再编码一次，单次解码后严格校验；元数据参数已是解码后的路径段，
// 不再解码，确保非法/双重编码路径的 404 不会输出可用 canonical。
function resolvePageCategory(rawCategory: string): string | null {
  return decodeArchiveCategoryParam(rawCategory)
}

function resolveMetadataCategory(rawCategory: string): string | null {
  return isUsableArchiveCategory(rawCategory) ? rawCategory : null
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { category: rawCategory, page: rawPage } = await params
  const category = resolveMetadataCategory(rawCategory)
  const page = parseArchivePageNumber(rawPage)
  if (!category || !page) return notFoundMetadata()
  if (page === 1) {
    const canonical = archivePagePath(1, category)
    if (!canonical) return notFoundMetadata()
    return {
      title: `${category} · 资讯归档 · ${PUBLIC_BROWSER_SITE_NAME}`,
      description: `浏览「${category}」分类下的公开行业资讯，按时间排序并支持分页阅读。`,
      alternates: { canonical },
      robots: { index: true, follow: true },
    }
  }
  try {
    const { data } = await loadPublicNewsArchive(category, page)
    if (data.items.length === 0) return notFoundMetadata()
  } catch {
    return notFoundMetadata()
  }
  const canonical = archivePagePath(page, category)
  if (!canonical) return notFoundMetadata()
  const title = `${category} · 资讯归档 · 第 ${page} 页 · ${PUBLIC_BROWSER_SITE_NAME}`
  const description = `浏览「${category}」分类下的公开行业资讯，第 ${page} 页，按时间排序并支持分页阅读。`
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

export default async function PublicNewsCategoryPaginatedPage({ params }: Props) {
  const { category: rawCategory, page: rawPage } = await params
  const category = resolvePageCategory(rawCategory)
  const page = parseArchivePageNumber(rawPage)
  if (!category || !page) notFound()
  if (page === 1) {
    const firstPagePath = archivePagePath(1, category)
    if (!firstPagePath) notFound()
    permanentRedirect(firstPagePath)
  }

  let loaded
  try {
    loaded = await loadPublicNewsArchive(category, page)
  } catch {
    return <PublicErrorState />
  }
  if (loaded.data.items.length === 0) notFound()

  return (
    <PublicNewsArchive
      page={page}
      category={category}
      items={loaded.data.items}
      hasMore={loaded.data.hasMore}
      categories={loaded.categories}
    />
  )
}
