import Link from 'next/link'
import PublicArticleCard from '@/components/public-article-card'
import PublicPageShell from '@/components/public-page-shell'
import type { PublicArchiveCategory } from '@/lib/public-archive-service'
import {
  archiveCategoryPath,
  archivePagePath,
  PUBLIC_ARCHIVE_MAX_PAGE,
} from '@/lib/public-archive-url'
import type { PublicArticleListItemDto } from '@/contracts/public-articles'

interface Props {
  page: number
  category: string | null
  items: readonly PublicArticleListItemDto[]
  hasMore: boolean
  categories: readonly PublicArchiveCategory[]
}

export default function PublicNewsArchive({ page, category, items, hasMore, categories }: Props) {
  const heading = category ? `${category} · 资讯归档` : '资讯归档'
  const empty = items.length === 0
  const categoryLinks = categories.flatMap((item) => {
    const href = archiveCategoryPath(item.name)
    return href ? [{ ...item, href }] : []
  })
  const prevHref = page > 1 ? archivePagePath(page - 1, category) : null
  const nextHref = hasMore && page < PUBLIC_ARCHIVE_MAX_PAGE ? archivePagePath(page + 1, category) : null

  return (
    <PublicPageShell active="archive" mainClassName="px-3 py-4 sm:px-6 sm:py-8">
      <div className="mx-auto max-w-[1040px]">
        <header className="border-b border-[var(--public-hairline)] pb-4">
          <h1 className="public-display text-2xl leading-tight text-[var(--public-ink)] sm:text-4xl">{heading}</h1>
        </header>

        {categoryLinks.length > 0 && (
          <nav className="mt-4 flex flex-wrap items-center gap-2" aria-label="资讯分类">
            <Link
              href="/news"
              aria-current={!category ? 'page' : undefined}
              className={`inline-flex h-8 items-center border px-2.5 text-sm transition-colors ${!category
                ? 'border-[var(--public-primary)] bg-[var(--public-surface-strong)] text-[var(--public-ink)]'
                : 'border-[var(--public-hairline)] text-[var(--public-muted)] hover:border-[var(--public-primary)] hover:text-[var(--public-ink)]'}`}
            >
              全部
            </Link>
            {categoryLinks.map((item) => {
              const active = category === item.name
              return (
                <Link
                  key={item.name}
                  href={item.href}
                  aria-current={active ? 'page' : undefined}
                  className={`inline-flex h-8 items-center gap-1.5 border px-2.5 text-sm transition-colors ${active
                    ? 'border-[var(--public-primary)] bg-[var(--public-surface-strong)] text-[var(--public-ink)]'
                    : 'border-[var(--public-hairline)] text-[var(--public-muted)] hover:border-[var(--public-primary)] hover:text-[var(--public-ink)]'}`}
                >
                  <span>{item.name}</span>
                  <span className="text-xs tabular-nums text-[var(--public-muted-soft)]">{item.count}</span>
                </Link>
              )
            })}
          </nav>
        )}

        {empty ? (
          <section className="mt-6 border border-[var(--public-hairline)] bg-[var(--public-surface)] px-6 py-14 text-center">
            <h2 className="public-display text-2xl text-[var(--public-ink)]">
              {category ? '该分类暂时没有公开文章' : '暂时没有公开文章'}
            </h2>
            {category && (
              <Link href="/news" className="public-pressable mt-4 inline-flex h-9 items-center border border-[var(--public-hairline-strong)] px-3 text-sm font-medium text-[var(--public-ink)] hover:border-[var(--public-primary)] hover:text-[var(--public-primary)]">
                查看全部归档
              </Link>
            )}
          </section>
        ) : (
          <>
            <ol className="mt-4" aria-label={`${heading}第 ${page} 页文章列表`}>
              {items.map((article) => (
                <PublicArticleCard key={article.id} article={article} />
              ))}
            </ol>

            <nav className="mt-6 flex items-center justify-between gap-3 border-t border-[var(--public-hairline)] pt-4" aria-label="归档分页">
              {prevHref ? (
                <Link
                  href={prevHref}
                  rel="prev"
                  className="public-pressable inline-flex h-9 items-center border border-[var(--public-hairline-strong)] px-3 text-sm font-medium text-[var(--public-ink)] hover:border-[var(--public-primary)] hover:text-[var(--public-primary)]"
                >
                  ← 上一页
                </Link>
              ) : <span />}
              <span className="text-xs tabular-nums text-[var(--public-muted)]">第 {page} 页</span>
              {nextHref ? (
                <Link
                  href={nextHref}
                  rel="next"
                  className="public-pressable inline-flex h-9 items-center border border-[var(--public-hairline-strong)] px-3 text-sm font-medium text-[var(--public-ink)] hover:border-[var(--public-primary)] hover:text-[var(--public-primary)]"
                >
                  下一页 →
                </Link>
              ) : <span />}
            </nav>
          </>
        )}
      </div>
    </PublicPageShell>
  )
}
