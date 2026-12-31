import PublicPageShell from '@/components/public-page-shell';
import PublicToolSection from './tool-section';
import type { PublicToolCategory } from './types';

export default function PublicToolsPage({
  categories,
  error = false,
}: {
  categories: readonly PublicToolCategory[];
  error?: boolean;
}) {
  const toolCount = categories.reduce((total, category) => total + category.tools.length, 0);
  return (
    <PublicPageShell active="tools" mainClassName="px-4 py-6 sm:px-6 sm:py-8">
      <header className="public-section-enter">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h1 className="public-display text-2xl leading-tight text-[var(--public-ink)] sm:text-4xl">工具中心</h1>
          <span className="shrink-0 text-xs tabular-nums text-[var(--public-muted)]">{toolCount} 个工具</span>
        </div>
        <p className="mt-2 min-w-0 max-w-3xl text-sm leading-6 text-[var(--public-body)] sm:text-base">选址、点位、地图与数据分析工具入口；标注“需密码”的工具需验证后打开，暂不可用的条目不提供链接。</p>
        {!error && categories.length > 0 && (
          <nav className="mt-3 flex flex-wrap items-center gap-2" aria-label="工具分类导航">
            {categories.map((category) => (
              <a
                key={category.id}
                href={`#public-tool-category-${category.id}`}
                className="inline-flex h-8 items-center border border-[var(--public-hairline)] px-2.5 text-xs text-[var(--public-muted)] transition-colors hover:border-[var(--public-primary)] hover:text-[var(--public-ink)]"
              >
                {category.label}
              </a>
            ))}
          </nav>
        )}
      </header>

      {error ? (
        <div className="mt-6 border border-[var(--public-hairline)] bg-[var(--public-surface-soft)] px-5 py-10 text-center">
          <p className="text-sm font-medium text-[var(--public-ink)]">工具目录暂时无法加载</p>
          <p className="mt-2 text-xs leading-6 text-[var(--public-muted)]">请稍后刷新页面重试。</p>
        </div>
      ) : categories.length === 0 ? (
        <div className="mt-6 border border-[var(--public-hairline)] bg-[var(--public-surface-soft)] px-5 py-10 text-center">
          <p className="text-sm font-medium text-[var(--public-ink)]">工具目录暂未配置</p>
        </div>
      ) : (
        <div className="mt-6 space-y-8 sm:mt-7 sm:space-y-9">
          {categories.map((category, index) => (
            <PublicToolSection key={category.id} category={category} sectionIndex={index} />
          ))}
        </div>
      )}
    </PublicPageShell>
  );
}
