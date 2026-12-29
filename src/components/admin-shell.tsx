'use client'

import { useCallback, useEffect, useState } from 'react'
import type { ComponentType } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { Activity, ExternalLink, Settings } from 'lucide-react'
import { URL_PARAM_DETAIL, URL_PARAM_TAB } from '@/components/crawl-log/constants'
import {
  fetchWorkQueueSummary,
  subscribeToWorkQueueSummary,
} from '@/features/work-queue-api.client'
import logo from '@/pic/Logo/icon-192x192.png'

type TabKey = 'crawl-log' | 'settings'

function AdminPageLoading() {
  return <div className="h-full animate-pulse bg-muted/20" aria-label="页面加载中" />
}

const loadCrawlLog = () => import('@/components/crawl-log-tab')
const loadSettings = () => import('@/components/settings-tab')

const CrawlLogTab = dynamic(loadCrawlLog, {
  loading: AdminPageLoading,
})
const SettingsTab = dynamic(loadSettings, {
  loading: AdminPageLoading,
})

const tabLoaders: Record<TabKey, () => Promise<unknown>> = {
  'crawl-log': loadCrawlLog,
  settings: loadSettings,
}

interface NavItem {
  key: TabKey
  label: string
  icon: ComponentType<{ className?: string; strokeWidth?: number }>
}

const navItems: NavItem[] = [
  { key: 'crawl-log', label: '工作台', icon: Activity },
  { key: 'settings', label: '设置', icon: Settings },
]

const SIDEBAR_ACTION_CLASS = 'flex h-9 w-full items-center gap-2 rounded-lg px-3 text-[13px] text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const MOBILE_NAV_ITEM_CLASS = 'flex h-full flex-1 flex-col items-center justify-center gap-1 rounded-lg transition-colors'

function readInitialTab(): TabKey {
  if (typeof window === 'undefined') return 'crawl-log'
  const params = new URLSearchParams(window.location.search)
  const tab = params.get(URL_PARAM_TAB)
  if (tab === 'settings' && !params.has('articleId') && !params.has(URL_PARAM_DETAIL)) return 'settings'
  return 'crawl-log'
}

function AdminContent({ initialTab, releaseLabel }: { initialTab: TabKey; releaseLabel: string }) {
  const [activeTab, setActiveTab] = useState<TabKey>(initialTab)
  const [visitedTabs, setVisitedTabs] = useState<Set<TabKey>>(() => new Set([initialTab]))
  const router = useRouter()
  const [queueCounts, setQueueCounts] = useState({ human: 0, technical: 0 })

  useEffect(() => {
    const syncFromUrl = () => {
      const tab = readInitialTab()
      setVisitedTabs((current) => current.has(tab) ? current : new Set(current).add(tab))
      setActiveTab(tab)
    }
    window.addEventListener('popstate', syncFromUrl)
    window.addEventListener('hot2:urlchange', syncFromUrl)
    return () => {
      window.removeEventListener('popstate', syncFromUrl)
      window.removeEventListener('hot2:urlchange', syncFromUrl)
    }
  }, [])

  const refreshQueueCounts = useCallback(() => {
    void fetchWorkQueueSummary().catch(() => undefined)
  }, [])

  useEffect(() => {
    const unsubscribe = subscribeToWorkQueueSummary((data) => {
      setQueueCounts({ human: data.human.total, technical: data.technical.total })
    })
    refreshQueueCounts()
    const handleFocus = () => refreshQueueCounts()
    window.addEventListener('focus', handleFocus)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', handleFocus)
    }
  }, [refreshQueueCounts])

  const handleTabChange = (tab: TabKey) => {
    setVisitedTabs((current) => current.has(tab) ? current : new Set(current).add(tab))
    setActiveTab(tab)
    refreshQueueCounts()
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (tab === 'crawl-log') url.searchParams.delete(URL_PARAM_TAB)
    else url.searchParams.set(URL_PARAM_TAB, tab)
    if (tab !== 'crawl-log') {
      url.searchParams.delete('articleId')
      url.searchParams.delete('panel')
      url.searchParams.delete(URL_PARAM_DETAIL)
      url.searchParams.delete('detailKind')
    }
    window.history.replaceState(null, '', url.toString())
  }

  const preloadTab = (tab: TabKey) => {
    void tabLoaders[tab]().then(() => {
      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        window.requestIdleCallback(() => {
          setVisitedTabs((current) => current.has(tab) ? current : new Set(current).add(tab))
        }, { timeout: 1_000 })
      }
    })
  }

  return (
    <div className="flex h-[100dvh] flex-col bg-background">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className="hidden w-[196px] shrink-0 flex-col border-r border-border bg-card sm:flex">
          <div className="flex items-center gap-2.5 border-b border-border px-4 py-4">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-primary">
              <img src={logo.src} alt="开发选址助手" className="h-full w-full object-cover" />
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-[13px] font-semibold leading-5 text-foreground">管理后台</h1>
              <p className="truncate text-[11px] leading-4 text-muted-foreground">开发选址助手</p>
            </div>
          </div>

          <nav className="flex-1 px-2 py-3" aria-label="后台主导航">
            <div className="space-y-1">
              {navItems.map((item) => {
                const isActive = activeTab === item.key
                const badge = item.key === 'crawl-log' ? queueCounts.human + queueCounts.technical : 0
                return (
                  <button
                    key={item.key}
                    onClick={() => handleTabChange(item.key)}
                    onMouseEnter={() => preloadTab(item.key)}
                    onFocus={() => preloadTab(item.key)}
                    aria-current={isActive ? 'page' : undefined}
                    className={`relative flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-[13px] font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${isActive ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}`}
                  >
                    {isActive && <span aria-hidden="true" className="absolute left-0 top-2 h-5 w-[3px] rounded-full bg-foreground" />}
                    <item.icon className="h-[17px] w-[17px] shrink-0" strokeWidth={1.8} />
                    <span>{item.label}</span>
                    {badge > 0 && (
                      <span className="ml-auto min-w-5 rounded-full bg-amber-100 px-1.5 text-center text-[11px] font-semibold leading-5 tabular-nums text-amber-800">
                        {badge}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </nav>

          <div className="border-t border-border px-2 py-3">
            <button
              onClick={() => router.push('/')}
              className={SIDEBAR_ACTION_CLASS}
            >
              <ExternalLink className="h-[15px] w-[15px] shrink-0" strokeWidth={1.8} />
              <span>返回前台</span>
            </button>
            <p
              className="mt-2 max-w-full truncate px-3 font-mono text-[11px] tracking-[0.04em] text-muted-foreground/80"
              title={releaseLabel}
            >
              {releaseLabel}
            </p>
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <div className="min-h-0 flex-1 overflow-hidden pb-[calc(4rem+env(safe-area-inset-bottom))] sm:pb-0">
            {visitedTabs.has('crawl-log') && (
              <section className={activeTab === 'crawl-log' ? 'h-full' : 'hidden'} aria-hidden={activeTab !== 'crawl-log'}>
                <CrawlLogTab active={activeTab === 'crawl-log'} />
              </section>
            )}
            {visitedTabs.has('settings') && (
              <section className={activeTab === 'settings' ? 'h-full' : 'hidden'} aria-hidden={activeTab !== 'settings'}>
                <SettingsTab active={activeTab === 'settings'} />
              </section>
            )}
          </div>
        </main>
      </div>

      <nav className="fixed bottom-0 left-0 right-0 z-40 flex h-16 items-stretch justify-around border-t border-border bg-card/95 px-2 pb-[env(safe-area-inset-bottom)] backdrop-blur sm:hidden">
        {navItems.map((item) => {
          const isActive = activeTab === item.key
          const badge = item.key === 'crawl-log' ? queueCounts.human + queueCounts.technical : 0
          return (
            <button
              key={item.key}
              onClick={() => handleTabChange(item.key)}
              onTouchStart={() => preloadTab(item.key)}
              aria-current={isActive ? 'page' : undefined}
              className={`${MOBILE_NAV_ITEM_CLASS} ${isActive ? 'text-foreground' : 'text-muted-foreground'}`}
            >
              <span className="relative">
                <item.icon className="h-[19px] w-[19px]" strokeWidth={isActive ? 2.1 : 1.7} />
                {badge > 0 && <span className="absolute -right-2 -top-1 min-w-4 rounded-full bg-amber-100 px-1 text-center text-[10px] font-semibold leading-4 text-amber-800">{badge}</span>}
              </span>
              <span className={`text-[11px] leading-none ${isActive ? 'font-semibold' : 'font-medium'}`}>{item.label}</span>
            </button>
          )
        })}
        <button
          onClick={() => router.push('/')}
          className={`${MOBILE_NAV_ITEM_CLASS} text-muted-foreground`}
          aria-label="返回前台"
        >
          <ExternalLink className="h-[19px] w-[19px]" strokeWidth={1.7} />
          <span className="text-[11px] font-medium leading-none">返回前台</span>
        </button>
      </nav>
    </div>
  )
}

export default function AdminShell({ initialTab = 'crawl-log', releaseLabel }: { initialTab?: TabKey; releaseLabel: string }) {
  return <AdminContent initialTab={initialTab} releaseLabel={releaseLabel} />
}
