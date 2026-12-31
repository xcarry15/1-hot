import type { MetadataRoute } from 'next'
import { listPublicSitemapArticles } from '@/lib/public-archive-service'
import { getPublicSiteUrl } from '@/lib/public-site'
import { buildPublicSitemapEntries } from '@/lib/public-sitemap'

export const dynamic = 'force-dynamic'

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getPublicSiteUrl()
  const articles = await listPublicSitemapArticles()
  return buildPublicSitemapEntries(baseUrl, articles)
}
