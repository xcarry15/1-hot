import { cache } from 'react'
import {
  getPublicArchivePage,
  listPublicArchiveCategories,
  type PublicArchiveCategory,
  type PublicArchivePageData,
} from '@/lib/public-archive-service'

export const loadPublicNewsArchive = cache(async (
  category: string | null,
  page: number,
): Promise<{ data: PublicArchivePageData; categories: PublicArchiveCategory[] }> => {
  const [data, categories] = await Promise.all([
    getPublicArchivePage({ page, category }),
    listPublicArchiveCategories(),
  ])
  return { data, categories }
})
