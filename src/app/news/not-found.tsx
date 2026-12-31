import Link from 'next/link'
import PublicMessagePage from '@/components/public-message-page'

export default function PublicNewsNotFound() {
  return (
    <PublicMessagePage
      eyebrow="404"
      title="页面不存在"
      description="这个归档页、分类或文章链接不存在，可能已经调整或下线。"
      actions={(
        <>
          <Link href="/news" className="public-pressable inline-flex h-10 items-center bg-[var(--public-primary)] px-4 text-sm font-medium text-white transition-colors hover:bg-[var(--public-primary-active)] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[color:rgb(204_120_92_/_0.25)]">
            查看资讯归档
          </Link>
          <Link href="/" className="public-pressable inline-flex h-10 items-center border border-[var(--public-hairline-strong)] px-4 text-sm font-medium text-[var(--public-ink)] transition-colors hover:border-[var(--public-primary)] hover:text-[var(--public-primary)]">
            返回首页
          </Link>
        </>
      )}
    />
  )
}
