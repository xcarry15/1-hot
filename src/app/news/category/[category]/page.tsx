import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import PublicErrorState from '@/components/public-error-state'
import PublicNewsArchive from '@/components/public-news-archive'
import { loadPublicNewsArchive } from '@/lib/public-archive-loader'
import {
  archiveCategoryPath,
  decodeArchiveCategoryParam,
  isUsableArchiveCategory,
} from '@/lib/public-archive-url'
import { PUBLIC_BROWSER_SITE_NAME, PUBLIC_SITE_NAME } from '@/lib/public-brand'
import { getPublicSiteUrl } from '@/lib/public-site'

export const dynamic = 'force-dynamic'

type Props = { params: Promise<{ category: string }> }

function categoryTitle(category: string): string {
  return `${category} · 资讯归档 · ${PUBLIC_BROWSER_SITE_NAME}`
}

function categoryDescription(category: string): string {
  return `浏览「${category}」分类下的公开行业资讯，按时间排序并支持分页阅读。`
}

function notFoundMetadata(): Metadata {
  return { title: `分类不存在 · ${PUBLIC_BROWSER_SITE_NAME}`, robots: { index: false, follow: true } }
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
  const { category: rawCategory } = await params
  const category = resolveMetadataCategory(rawCategory)
  if (!category) return notFoundMetadata()
  try {
    const { data } = await loadPublicNewsArchive(category, 1)
    if (data.items.length === 0) return notFoundMetadata()
  } catch {
    return notFoundMetadata()
  }
  const canonical = archiveCategoryPath(category)
  if (!canonical) return notFoundMetadata()
  const title = categoryTitle(category)
  const description = categoryDescription(category)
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

export default async function PublicNewsCategoryPage({ params }: Props) {
  const { category: rawCategory } = await params
  const category = resolvePageCategory(rawCategory)
  if (!category) notFound()

  let loaded
  try {
    loaded = await loadPublicNewsArchive(category, 1)
  } catch {
    return <PublicErrorState />
  }
  if (loaded.data.items.length === 0) notFound()

  return (
    <PublicNewsArchive
      page={1}
      category={category}
      items={loaded.data.items}
      hasMore={loaded.data.hasMore}
      categories={loaded.categories}
    />
  )
}
