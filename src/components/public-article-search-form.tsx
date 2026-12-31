'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'

interface Props {
  search: string
  hasFilter: boolean
  className?: string
}

const PLACEHOLDER_KEYWORDS = ['标题', '品牌', '事件'] as const

export default function PublicArticleSearchForm({ search, hasFilter, className = '' }: Props) {
  const [value, setValue] = useState(search)
  const [focused, setFocused] = useState(false)
  const showPlaceholder = value.length === 0 && !focused

  useEffect(() => {
    setValue(search)
  }, [search])

  return (
    <form method="get" className={`flex w-full min-w-0 items-center gap-2 ${className}`}>
      <label className="relative min-w-0 flex-1">
        <span className="sr-only">搜索文章</span>
        <input
          name="q"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          className="h-9 w-full rounded-none border border-[var(--public-hairline)] bg-transparent px-3 text-sm text-[var(--public-ink)] outline-none transition-[border-color,box-shadow] focus:border-[var(--public-primary)] focus:ring-4 focus:ring-[color:rgb(204_120_92_/_0.15)]"
        />
        {showPlaceholder && (
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-3 right-3 flex items-center gap-0.5 truncate text-sm text-[var(--public-muted-soft)]">
            <span className="shrink-0">搜索</span>
            {PLACEHOLDER_KEYWORDS.map((keyword, index) => (
              <span key={keyword} className="inline-flex shrink-0 items-center">
                <span className="font-medium text-[var(--public-primary)]">{keyword}</span>
                {index < PLACEHOLDER_KEYWORDS.length - 1 && <span>、</span>}
              </span>
            ))}
          </span>
        )}
      </label>
      <button type="submit" className="public-pressable h-9 shrink-0 rounded-none bg-[var(--public-primary)] px-3 text-sm font-medium text-white transition-colors hover:bg-[var(--public-primary-active)] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[color:rgb(204_120_92_/_0.25)] sm:px-4">搜索</button>
      {hasFilter && <Link href="/" className="shrink-0 px-1 text-sm text-[var(--public-muted)] underline-offset-4 transition-colors hover:text-[var(--public-primary)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--public-primary)]">清除</Link>}
    </form>
  )
}
