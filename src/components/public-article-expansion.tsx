import Link from 'next/link'

export interface PublicArticleRelatedTool {
  id: string
  name: string
  href: string
}

interface Props {
  article: {
    category: string
    title: string
    summary: string
    keyPoints: readonly string[]
  }
  relatedTools: readonly PublicArticleRelatedTool[]
}

function categoryChecks(category: string): string[] | null {
  if (/餐|饮|咖啡|茶|烘焙|食品/.test(category)) {
    return [
      '核对门店模型：面积、后厨排烟/排污条件、午晚市与外卖占比，是否与原文提到的门店类型一致。',
      '核对点位与商圈：用地图/POI 工具查看周边同类餐饮密度、客流出入口与停靠条件。',
    ]
  }
  if (/零售|便利店|超市|百货|服装|鞋|美妆|母婴|数码/.test(category)) {
    return [
      '核对门店模型：目标客群、临街展示与动线、仓储补货条件和租金承受力。',
      '核对竞争与替代：用地图/POI 工具查看同品类密度、周边商业体与到店便利性。',
    ]
  }
  if (/加盟|连锁|品牌/.test(category)) {
    return [
      '核对拓展信息：区分品牌计划、区域授权与单店已签约/已开业事实，回到原文确认。',
      '核对已开门店表现与授权政策，再评估是否适合本地复制。',
    ]
  }
  return null
}

export default function PublicArticleExpansion({ article, relatedTools }: Props) {
  const category = article.category.trim()
  const checks = categoryChecks(category)
  if (!checks) return null

  const suggestions = [...checks]
  if (article.keyPoints.length > 0 || article.summary.trim()) {
    suggestions.push('核对原文中的动作、地点与时间是否对应同一门店或项目，避免把计划当作已开业事实。')
  }

  return (
    <section className="mt-7 border-t border-[var(--public-hairline)] pt-5" aria-labelledby="article-expansion-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="article-expansion-title" className="text-sm font-semibold text-[var(--public-primary)]">选址核对建议</h2>
        <span className="text-xs text-[var(--public-muted)]">分析 / 非原文事实</span>
      </div>
      <p className="mt-2 text-xs leading-6 text-[var(--public-muted)]">
        基于文章公开分类{category ? `「${category}」` : ''}与要点整理；原文事实以文章内容及原始来源为准。
      </p>
      <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm leading-7 text-[var(--public-body)]">
        {suggestions.map((item) => <li key={item}>{item}</li>)}
      </ul>
      {relatedTools.length > 0 && (
        <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="text-[var(--public-muted)]">公开工具：</span>
          {relatedTools.map((tool) => (
            <a
              key={tool.id}
              href={tool.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[var(--public-primary)] underline underline-offset-4 hover:text-[var(--public-primary-active)]"
            >
              {tool.name}
            </a>
          ))}
          <Link href="/tools" className="text-[var(--public-primary)] underline underline-offset-4 hover:text-[var(--public-primary-active)]">全部工具</Link>
        </p>
      )}
    </section>
  )
}
