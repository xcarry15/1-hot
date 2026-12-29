'use client'

import { useState, useCallback, useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Textarea } from '@/components/ui/textarea'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Plus,
  Trash2,
  Loader2,
  Tag,
  Search,
  RefreshCw,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  KEYWORD_BLACKLIST_CATEGORY,
  KEYWORD_DEFAULT_CATEGORY,
} from '@/contracts/keywords'
import { EmptyState } from '@/components/ui/empty-state'
import {
  bulkAddKeywords,
  bulkClearKeywords,
  deleteKeyword,
  deleteKeywordCandidate,
  fetchKeywords,
  fetchKeywordCandidates,
  rebuildKeywordHitCounts,
  dismissKeywordCandidates,
  updateKeywordCandidate,
  type KeywordCandidate,
} from '@/features/keywords-api.client'

// ========== Types ==========

interface Keyword {
  id: string
  category: string
  word: string
  createdAt?: string
  hitCount: number
}

type BulkAction = 'clear-all'

type KeywordGroup =
  | { key: string; label: string; kind: 'keywords'; items: Keyword[] }
  | { key: string; label: string; kind: 'candidates'; items: KeywordCandidate[] }

// ========== Main Keywords Tab ==========

export default function KeywordsTab() {
  const [keywords, setKeywords] = useState<Keyword[]>([])
  const [candidates, setCandidates] = useState<KeywordCandidate[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [clearAllDialogOpen, setClearAllDialogOpen] = useState(false)
  const [bulkLoading, setBulkLoading] = useState(false)
  const [rebuildingHits, setRebuildingHits] = useState(false)
  const [bulkText, setBulkText] = useState('')
  const [bulkCategory, setBulkCategory] = useState<string>(KEYWORD_DEFAULT_CATEGORY)
  const [search, setSearch] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const loadRequestRef = useRef(0)

  const loadKeywords = useCallback(async () => {
    const requestId = ++loadRequestRef.current
    setLoadError(null)
    setLoading(true)
    try {
      const [data, candidateData] = await Promise.all([fetchKeywords(), fetchKeywordCandidates()])
      if (requestId !== loadRequestRef.current) return
      setKeywords(data)
      setCandidates(candidateData)
    } catch (error) {
      if (requestId !== loadRequestRef.current) return
      const message = error instanceof Error && error.message ? error.message : '获取关键词失败'
      setLoadError(message)
      toast.error(message)
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false)
    }
  }, [])

  const handleCandidate = async (candidate: KeywordCandidate, action: 'approve-candidate' | 'dismiss-candidate') => {
    if (bulkLoading || rebuildingHits) return
    try {
      const result = await updateKeywordCandidate(candidate.id, action)
      await loadKeywords()
      toast.success(action === 'approve-candidate' ? `已采用「${candidate.phrase}」，恢复 ${result.restored} 篇${result.processQueued ? '，处理流水线已启动' : ''}` : '候选词已永久忽略')
    } catch {
      toast.error('候选词操作失败')
    }
  }

  useEffect(() => {
    const handle = setTimeout(loadKeywords, 0)
    return () => clearTimeout(handle)
  }, [loadKeywords])

  const handleDelete = async (id: string) => {
    if (bulkLoading || rebuildingHits) return
    try {
      await deleteKeyword(id)
      toast.success('关键词已删除')
      loadKeywords()
    } catch {
      toast.error('删除失败')
    }
  }

  const handleSearch = () => setSearch(searchInput.trim())

  const handleDeleteCandidate = async (candidate: KeywordCandidate) => {
    if (bulkLoading || rebuildingHits) return
    try {
      await deleteKeywordCandidate(candidate.id)
      toast.success('处理后的关键词已删除')
      loadKeywords()
    } catch {
      toast.error('删除失败')
    }
  }

  const runBulkAction = async (action: BulkAction) => {
    setBulkLoading(true)
    try {
      const data = await bulkClearKeywords()
      toast.success(`已清空 ${data.deleted} 个关键词`)
      loadKeywords()
    } catch {
      toast.error('操作失败')
    } finally {
      setBulkLoading(false)
      setClearAllDialogOpen(false)
    }
    void action
  }

  const handleClearAll = () => runBulkAction('clear-all')

  const handleRebuildHitCounts = async () => {
    if (rebuildingHits || bulkLoading) return
    setRebuildingHits(true)
    try {
      const result = await rebuildKeywordHitCounts()
      await loadKeywords()
      toast.success(`已重算命中数量，恢复 ${result.rebuiltHits} 条命中明细`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '重算关键词命中数量失败')
    } finally {
      setRebuildingHits(false)
    }
  }

  const handleBulkAdd = async () => {
    if (!bulkText.trim() || bulkLoading || rebuildingHits) return
    setBulkLoading(true)
    try {
      const data = await bulkAddKeywords(bulkText, bulkCategory)
      if (data.error) {
        toast.error(data.error)
        return
      }
      const skippedHint = data.skipped && data.skipped > 0 ? `（${data.skipped} 个重复已在词库）` : ''
      toast.success(`已添加 ${data.imported} 个关键词到「${bulkCategory}」${skippedHint}`)
      setBulkText('')
      loadKeywords()
    } catch {
      toast.error('添加失败')
    } finally {
      setBulkLoading(false)
    }
  }

  // Group keywords by category
  const filtered = search.trim()
    ? keywords.filter(kw => kw.word.includes(search.trim()))
    : keywords
  const grouped = filtered.reduce<Record<string, Keyword[]>>((acc, kw) => {
    if (!acc[kw.category]) acc[kw.category] = []
    acc[kw.category].push(kw)
    return acc
  }, {})
  const keywordCategoryOptions = Array.from(new Set([
    KEYWORD_DEFAULT_CATEGORY,
    KEYWORD_BLACKLIST_CATEGORY,
    ...keywords.map(keyword => keyword.category),
  ])).sort((left, right) => {
    const priority = (category: string) => {
      if (category === KEYWORD_DEFAULT_CATEGORY) return 0
      if (category === KEYWORD_BLACKLIST_CATEGORY) return 1
      return 2
    }
    return priority(left) - priority(right) || left.localeCompare(right)
  })
  // 先按组内数量排序，数量相同再按名称稳定排序。
  const groupKeys = Object.keys(grouped).sort((a, b) => {
    const countDifference = grouped[b].length - grouped[a].length
    if (countDifference !== 0) return countDifference
    return a.localeCompare(b)
  })
  const pendingCandidates = candidates.filter(candidate => candidate.status === 'pending')
  const reviewedCandidates = candidates.filter(candidate => candidate.status !== 'pending')

  const handleDismissAllCandidates = async () => {
    if (pendingCandidates.length === 0 || bulkLoading || rebuildingHits) return
    setBulkLoading(true)
    try {
      const result = await dismissKeywordCandidates(pendingCandidates.map((candidate) => candidate.id))
      await loadKeywords()
      toast.success(`已忽略 ${result.dismissed} 个候选词`)
    } catch {
      toast.error('候选词操作失败')
    } finally {
      setBulkLoading(false)
    }
  }

  // 采用候选词后会同步写入“提取”关键词；“已采用”只是同一条记录的历史状态，不再重复展示。
  const reviewedCandidateGroups = [
    { key: 'dismissed', label: '永久忽略', items: reviewedCandidates.filter(candidate => candidate.status === 'dismissed') },
  ]
  const displayedReviewedCandidateCount = reviewedCandidateGroups.reduce((total, group) => total + group.items.length, 0)
  const getGroupPriority = (group: KeywordGroup) => {
    if (group.kind === 'keywords' && group.label === KEYWORD_BLACKLIST_CATEGORY) return -1
    if (group.key === 'dismissed') return 0
    if (group.kind === 'keywords' && group.label === '提取') return 1
    if (group.kind === 'keywords' && group.label === 'default') return 2
    return 3
  }
  const keywordGroups: KeywordGroup[] = [
    ...groupKeys.map(group => ({ key: `keyword-${group}`, label: group, kind: 'keywords' as const, items: grouped[group] })),
    ...reviewedCandidateGroups.map(group => ({ key: group.key, label: group.label, kind: 'candidates' as const, items: group.items })),
  ].filter(group => group.items.length > 0)
    .map((group, index) => ({ group, index }))
    .sort((left, right) => {
      const priorityDifference = getGroupPriority(left.group) - getGroupPriority(right.group)
      if (priorityDifference !== 0) return priorityDifference
      return right.group.items.length - left.group.items.length || left.index - right.index
    })
    .map(({ group }) => group)
  const sortedKeywordGroups: KeywordGroup[] = keywordGroups.map(group => (
    group.kind === 'keywords'
      ? { ...group, items: [...group.items].sort((left, right) => right.hitCount - left.hitCount || left.word.localeCompare(right.word)) }
      : { ...group, items: [...group.items].sort((left, right) => right.occurrences - left.occurrences || left.phrase.localeCompare(right.phrase)) }
  ))

  const getGroupClassName = (group: KeywordGroup) => {
    if (group.kind === 'keywords' && group.label === KEYWORD_BLACKLIST_CATEGORY) return 'border-red-200 bg-red-50/40'
    if (group.key === 'dismissed') return 'border-border bg-muted/30'
    if (group.kind === 'keywords' && group.label === '提取') return 'border-sky-200 bg-sky-50/40'
    if (group.kind === 'keywords' && group.label === 'default') return 'border-amber-200 bg-amber-50/40'
    return 'border-border bg-card'
  }

  const renderKeywordGroupItem = (item: Keyword | KeywordCandidate, groupLabel: string) => {
    const isKeyword = 'word' in item
    const word = isKeyword ? item.word : item.phrase
    const count = isKeyword ? item.hitCount : item.occurrences
    const countLabel = isKeyword ? '命中' : '出现'
    const handleItemDelete = () => {
      if (typeof window !== 'undefined' && !window.confirm(`确认删除「${word}」？`)) return
      if (isKeyword) void handleDelete(item.id)
      else void handleDeleteCandidate(item)
    }

    return (
      <div key={item.id} className="flex min-h-7 w-fit max-w-full items-center gap-1 px-1 py-0.5" title={`${countLabel} ${count} 次`}>
        <button
          type="button"
          onClick={handleItemDelete}
          disabled={bulkLoading || rebuildingHits}
          className="min-w-0 max-w-full truncate text-left text-xs transition-colors hover:text-destructive hover:line-through"
          aria-label={`删除${groupLabel}关键词 ${word}`}
          title={`点击删除「${word}」`}
        >
          {word}
        </button>
        <span className="shrink-0 whitespace-nowrap text-[11px] tabular-nums text-muted-foreground">{count}</span>
      </div>
    )
  }

  const renderCandidate = (candidate: KeywordCandidate) => (
    <div key={candidate.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div
          className="truncate text-xs font-medium"
          title={candidate.sampleTitles.length > 0 ? candidate.sampleTitles.join('；') : candidate.phrase}
        >
          {candidate.phrase}
        </div>
        <div className="mt-0.5 text-[11px] text-muted-foreground">
          出现 {candidate.occurrences} 次 · {candidate.sourceCount} 个来源 · 可恢复 {candidate.recallCount} 篇
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button
          size="sm"
          className="h-7 px-2.5 text-xs"
          onClick={() => void handleCandidate(candidate, 'approve-candidate')}
          disabled={bulkLoading || rebuildingHits}
          aria-label="采用并恢复"
          title="采用并恢复"
        >
          采用
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2.5 text-xs"
          onClick={() => void handleCandidate(candidate, 'dismiss-candidate')}
          disabled={bulkLoading || rebuildingHits}
          aria-label="永久忽略"
          title="永久忽略"
        >
          忽略
        </Button>
      </div>
    </div>
  )

  if (loading && keywords.length === 0 && candidates.length === 0) {
    return (
      <div className="space-y-3 p-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </div>
    )
  }

  if (loadError && keywords.length === 0 && candidates.length === 0) {
    return (
      <EmptyState
        title="关键词加载失败"
        description={loadError}
        action={
          <Button size="sm" variant="outline" onClick={() => void loadKeywords()} disabled={loading}>
            {loading ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
            重新加载
          </Button>
        }
      />
    )
  }

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="border-b border-border bg-card px-3 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
          <Tag className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-semibold">关键词</span>
          <Badge variant="secondary" className="px-2 py-0.5 text-[11px] tabular-nums">{keywords.length}</Badge>
          <span className="text-xs text-muted-foreground">黑名单直接拦截，其余命中后抓取</span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2.5 text-xs"
              onClick={() => void handleRebuildHitCounts()}
              disabled={keywords.length === 0 || bulkLoading || rebuildingHits}
              title="按当前词库重算近 90 天已抓取文章的命中数"
            >
              {rebuildingHits ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              <span>重算命中</span>
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2.5 text-xs text-destructive hover:border-red-200 hover:bg-red-50 hover:text-destructive"
              onClick={() => setClearAllDialogOpen(true)}
              disabled={keywords.length === 0 || bulkLoading || rebuildingHits}
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>清空</span>
            </Button>
          </div>
        </div>
      </div>

      {loadError && (keywords.length > 0 || candidates.length > 0) && (
        <div role="alert" className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <span>刷新失败，当前显示上次结果。</span>
          <Button size="sm" variant="outline" onClick={() => void loadKeywords()} disabled={loading} className="h-7 shrink-0 px-2.5 text-xs">
            {loading ? <Loader2 className="mr-1 h-3 w-3 animate-spin" /> : null}
            重试
          </Button>
        </div>
      )}

      <ScrollArea className="flex-1 min-h-0">
        <div className="flex min-h-full flex-col gap-3 p-3 sm:p-4">
          <section className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <Textarea
                rows={1}
                placeholder="输入关键词，每行一个"
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                className="h-9 min-h-9 min-w-[200px] flex-1 basis-full resize-y py-2 text-xs sm:basis-auto"
              />
              <Select value={bulkCategory} onValueChange={setBulkCategory}>
                <SelectTrigger
                  size="sm"
                  className="h-9 w-24 shrink-0 px-2 text-xs"
                  aria-label="关键词分组"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {keywordCategoryOptions.map(category => (
                    <SelectItem key={category} value={category} className="text-xs">
                      {category}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button size="sm" variant="outline" onClick={handleBulkAdd} disabled={!bulkText.trim() || bulkLoading || rebuildingHits} className="h-9 shrink-0 gap-1 px-3 text-xs">
                {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                添加
              </Button>
            </div>
            <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto">
              <Input
                className="h-9 min-w-0 flex-1 text-xs sm:w-48 sm:flex-none"
                placeholder="搜索关键词"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSearch()
                }}
              />
              <Button
                size="sm"
                variant="outline"
                className="h-9 shrink-0 gap-1 px-3 text-xs"
                onClick={handleSearch}
                title="搜索关键词"
              >
                <Search className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">搜索</span>
              </Button>
              {search && <span className="shrink-0 text-[11px] text-muted-foreground">
                {groupKeys.reduce((acc, g) => acc + grouped[g].filter(kw => kw.word.includes(search)).length, 0)} 个结果
              </span>}
            </div>
          </section>

          <div className={pendingCandidates.length > 0 ? 'grid min-h-0 gap-3 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]' : 'min-h-0'}>
            {pendingCandidates.length > 0 && <section className="min-w-0 overflow-hidden rounded-xl border border-amber-200 bg-card shadow-[0_1px_2px_rgba(16,24,40,0.03)]">
              <div className="flex h-10 items-center gap-2 border-b border-amber-200 bg-amber-50/60 px-3">
                <span className="text-xs font-semibold">待确认候选</span>
                <Badge variant="secondary" className="px-2 py-0.5 text-[11px] tabular-nums">{pendingCandidates.length}</Badge>
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto h-7 shrink-0 px-2 text-xs"
                  onClick={() => void handleDismissAllCandidates()}
                  disabled={bulkLoading || rebuildingHits}
                >
                  {bulkLoading ? <Loader2 className="mr-0.5 h-3 w-3 animate-spin" /> : null}
                  一键忽略
                </Button>
              </div>
              <div className="max-h-[540px] divide-y divide-border/70 overflow-y-auto bg-card">
                {pendingCandidates.map(renderCandidate)}
              </div>
            </section>}

            <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-[0_1px_2px_rgba(16,24,40,0.03)]">
              <div className="flex h-10 items-center gap-2 border-b border-border px-3">
                <span className="shrink-0 text-xs font-semibold">关键词分组</span>
                <Badge variant="secondary" className="px-2 py-0.5 text-[11px] tabular-nums">{keywords.length + displayedReviewedCandidateCount}</Badge>
              </div>

              <div className="max-h-[540px] overflow-auto p-3">
                {keywords.length === 0 && displayedReviewedCandidateCount === 0 ? (
                  <EmptyState
                    title="暂无关键词"
                    description="添加要抓取的关键词；词库为空时不过滤"
                    className="py-6"
                  />
                ) : keywordGroups.length === 0 ? (
                  <EmptyState title={`未找到包含「${search}」的关键词`} className="py-6" />
                ) : (
                  <div className="flex min-w-full flex-wrap items-start gap-2.5">
                    {sortedKeywordGroups.map(group => (
                      <section key={group.key} className={`w-fit min-w-[140px] max-w-[320px] shrink-0 overflow-hidden rounded-lg border ${getGroupClassName(group)}`}>
                        <div className="flex h-8 items-center gap-1.5 border-b border-border/70 bg-card/60 px-2.5">
                    <span className="truncate text-xs font-semibold text-foreground">{group.label}</span>
                          <span className="rounded bg-muted px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground">{group.items.length}</span>
                        </div>
                        <div className="space-y-0 px-1.5 py-1">
                          {group.items.map(item => renderKeywordGroupItem(item, group.label))}
                        </div>
                      </section>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      </ScrollArea>

      <AlertDialog open={clearAllDialogOpen} onOpenChange={setClearAllDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>清空所有关键词？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除全部 {keywords.length} 个关键词，之后不再按关键词过滤，且无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={bulkLoading}>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleClearAll}
              disabled={bulkLoading}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {bulkLoading ? <Loader2 className="h-4 w-4 animate-spin mr-1" /> : null}
              确认清空
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
