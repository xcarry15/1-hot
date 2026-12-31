import { Settings2 } from 'lucide-react'
import Link from 'next/link'
import { PUBLIC_SITE_NAME, PUBLIC_SITE_TAGLINE } from '@/lib/public-brand'

export default function PublicFooter() {
  return (
    <footer className="mt-8 border-t border-[var(--public-hairline)] bg-[var(--public-surface-soft)]">
      <div className="mx-auto flex max-w-[1200px] flex-col gap-2 px-4 py-6 text-xs text-[var(--public-muted)] sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div>
          <span className="font-medium text-[var(--public-ink)]">{PUBLIC_SITE_NAME}</span>
          <span className="mx-2 text-[var(--public-hairline-strong)]">·</span>
          <span>{PUBLIC_SITE_TAGLINE}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <Link href="/news" className="text-[var(--public-muted)] underline-offset-4 transition-colors hover:text-[var(--public-primary)] hover:underline">资讯归档</Link>
          <Link href="/tools" className="text-[var(--public-muted)] underline-offset-4 transition-colors hover:text-[var(--public-primary)] hover:underline">选址工具</Link>
          <Link href="/about" className="text-[var(--public-muted)] underline-offset-4 transition-colors hover:text-[var(--public-primary)] hover:underline">关于</Link>
          <span className="text-[var(--public-hairline-strong)]" aria-hidden="true">·</span>
          <Link
            href="/admin"
            prefetch={false}
            aria-label="后台管理"
            title="后台管理"
            className="public-pressable inline-flex h-8 w-8 items-center justify-center text-[var(--public-muted)] transition-colors hover:text-[var(--public-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--public-primary)]"
          >
            <Settings2 aria-hidden="true" className="h-4 w-4" strokeWidth={1.6} />
          </Link>
        </div>
      </div>
    </footer>
  )
}
