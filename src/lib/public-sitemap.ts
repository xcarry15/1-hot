import {
  archiveCategoryPath,
  archivePagePath,
  PUBLIC_ARCHIVE_MAX_CATEGORIES,
  PUBLIC_ARCHIVE_MAX_PAGE,
  PUBLIC_ARCHIVE_PAGE_SIZE,
  PUBLIC_SITEMAP_MAX_URLS,
  isUsableArchiveCategory,
} from '@/lib/public-archive-url'

export interface PublicSitemapArticleInput {
  id: string
  category: string
  lastModified: Date
}

export type PublicSitemapEntry = {
  url: string
  lastModified?: Date
  changeFrequency: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never'
  priority: number
}

function maxLastModified(items: readonly PublicSitemapArticleInput[], start = 0, end = items.length): Date | undefined {
  let latest: Date | undefined
  for (let index = start; index < end; index += 1) {
    const date = items[index].lastModified
    if (!latest || date.getTime() > latest.getTime()) latest = date
  }
  return latest
}

export function buildPublicSitemapEntries(
  baseUrl: URL,
  articles: readonly PublicSitemapArticleInput[],
  maxUrls = PUBLIC_SITEMAP_MAX_URLS,
): PublicSitemapEntry[] {
  const limit = Number.isSafeInteger(maxUrls) && maxUrls > 0 ? maxUrls : 0
  if (limit === 0) return []
  const entries: PublicSitemapEntry[] = []
  const seen = new Set<string>()
  const add = (entry: PublicSitemapEntry): boolean => {
    if (entries.length >= limit) return false
    if (seen.has(entry.url)) return true
    seen.add(entry.url)
    entries.push(entry)
    return true
  }

  const latest = maxLastModified(articles)
  add({
    url: baseUrl.toString(),
    ...(latest ? { lastModified: latest } : {}),
    changeFrequency: 'hourly',
    priority: 1,
  })
  add({
    url: new URL('/news', baseUrl).toString(),
    ...(latest ? { lastModified: latest } : {}),
    changeFrequency: 'hourly',
    priority: 0.8,
  })
  add({ url: new URL('/tools', baseUrl).toString(), changeFrequency: 'monthly', priority: 0.6 })
  add({ url: new URL('/about', baseUrl).toString(), changeFrequency: 'monthly', priority: 0.3 })

  for (const article of articles) {
    const added = add({
      url: new URL(`/news/${article.id}`, baseUrl).toString(),
      lastModified: article.lastModified,
      changeFrequency: 'daily',
      priority: 0.8,
    })
    if (!added) return entries
  }

  const addArchivePages = (items: readonly PublicSitemapArticleInput[], category?: string) => {
    const pageCount = Math.min(Math.ceil(items.length / PUBLIC_ARCHIVE_PAGE_SIZE), PUBLIC_ARCHIVE_MAX_PAGE)
    for (let page = 2; page <= pageCount; page += 1) {
      const path = archivePagePath(page, category)
      if (!path) continue
      const start = (page - 1) * PUBLIC_ARCHIVE_PAGE_SIZE
      const lastModified = maxLastModified(items, start, Math.min(start + PUBLIC_ARCHIVE_PAGE_SIZE, items.length))
      if (!add({
        url: new URL(path, baseUrl).toString(),
        ...(lastModified ? { lastModified } : {}),
        changeFrequency: 'daily',
        priority: 0.4,
      })) return false
    }
    return true
  }

  if (!addArchivePages(articles)) return entries

  const categoryGroups = new Map<string, PublicSitemapArticleInput[]>()
  for (const article of articles) {
    const category = article.category.trim()
    if (!isUsableArchiveCategory(category)) continue
    const group = categoryGroups.get(category) ?? []
    group.push(article)
    categoryGroups.set(category, group)
  }
  const categories = [...categoryGroups.entries()]
    .sort(([leftName, leftItems], [rightName, rightItems]) => (
      rightItems.length - leftItems.length || leftName.localeCompare(rightName, 'zh-CN')
    ))
    .slice(0, PUBLIC_ARCHIVE_MAX_CATEGORIES)

  for (const [category, items] of categories) {
    const categoryPath = archiveCategoryPath(category)
    if (!categoryPath) continue
    const added = add({
      url: new URL(categoryPath, baseUrl).toString(),
      ...(maxLastModified(items) ? { lastModified: maxLastModified(items) } : {}),
      changeFrequency: 'daily',
      priority: 0.6,
    })
    if (!added) return entries
    if (!addArchivePages(items, category)) return entries
  }

  return entries
}
