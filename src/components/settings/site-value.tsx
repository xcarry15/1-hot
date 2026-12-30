'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import type { SiteValueBacktestResult, SiteValueCandidate, SiteValueCandidateResult } from '@/contracts/site-selection'
import {
  SITE_VALUE_ACTION_LABELS,
  SITE_VALUE_CHANNEL_LABELS,
  SITE_VALUE_ENTITY_LABELS,
  SITE_VALUE_OBSERVATION_LABELS,
  SITE_VALUE_RISK_LABELS,
  SITE_VALUE_STAGE_LABELS,
} from '@/contracts/site-selection'
import { fetchSiteValueBacktest, fetchSiteValueCandidates } from '@/features/site-value-api.client'
import { isRequestAborted } from '@/lib/request-json.client'
import type { Settings } from './types'

interface Props {
  settings: Settings
  setSettings: React.Dispatch<React.SetStateAction<Settings>>
  savedAutoPushEnabled: boolean
}

const EXCLUSION_REASON_LABELS: Record<string, string> = {
  ineligible_or_source: '不符合公开条件或来源不可用',
  ad: '广告/软文',
  relevance_below_threshold: '相关度未达标',
  online_only: '纯线上/无线下实体',
  negated_action: '动作被否定/取消',
  action_conflict: '动作或阶段冲突',
  rumor: '传闻/未证实',
  low_confidence: 'AI 置信度偏低或缺失',
  city_conflict: '多城市/城市冲突',
  missing_action: '无开关店/拓展动作',
  no_store_action: '无开关店/拓展动作',
  missing_city: '缺城市',
  missing_brand: '缺品牌',
  legal_risk: '法律/监管风险',
  financial_risk: '财务/经营风险',
  reputation_risk: '舆情/口碑风险',
  closure_only: '仅关店线索',
  entity_unknown: '实体属性不确定',
  score_below_threshold: '选址分不足',
  other: '其他',
}

const EVIDENCE_FIELD_LABELS: Record<string, string> = {
  brand: '品牌',
  city: '城市',
  project: '商业项目',
  action: '动作',
  channel: '渠道',
  risk: '风险',
  entity: '实体',
}

const CASE_TAG_LABELS: Record<string, string> = {
  manual_force: '人工推送',
  site: '人工推荐命中',
  strict_auto: '自动补推命中',
  base: '原规则命中',
  base_miss: '未达原规则',
  simple_drop_miss: '未达降低5分',
  site_increment_over_base: '较原规则新增',
  manual_recovered_by_site: '补回原规则漏掉的人工推送',
  base_only: '仅原规则',
  same_band_public: '降低5分区间',
  site_not_recommended: '人工推荐未命中',
  manual_observation: '人工观察',
  manual_review: '人工观察线索',
}

type CandidateGroup = 'recommend' | 'observe'

const ROW_GRID = 'grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_56px_78px_84px_48px] sm:gap-x-3 sm:px-4 sm:py-2'
const HEADER_GRID = 'hidden border-t border-border bg-muted/20 px-3 py-1 text-xs text-muted-foreground sm:grid sm:grid-cols-[minmax(0,1fr)_56px_78px_84px_48px] sm:gap-x-3 sm:px-4'

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function labelList(keys: string[], labels: Record<string, string>): string {
  return keys.map((key) => labels[key] ?? key).join('、')
}

function compactDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  return match ? `${match[2]}-${match[3]}` : value
}

function compactDateRange(start: string, end: string): string {
  if (start.length >= 4 && end.length >= 4 && start.slice(0, 4) === end.slice(0, 4)) {
    return `${compactDate(start)}～${compactDate(end)}`
  }
  return `${start}～${end}`
}

function candidateStatus(candidate: SiteValueCandidate): string {
  if (candidate.autoEligible) return '可自动补推'
  if (candidate.legacyPushEligible) return '已达原门槛'
  return '待人工审核'
}

function truncationHint(result: SiteValueCandidateResult): string {
  const hints: string[] = []
  if (result.scanTruncated) hints.push(`仅检查最近 ${result.scanLimit} 条`)
  if (result.displayTruncated) hints.push(`显示 ${result.items.length}/${result.eligibleCandidates} 条`)
  return hints.join('，')
}

export default function SiteValuePanel({ settings, setSettings, savedAutoPushEnabled }: Props) {
  const [days, setDays] = useState<7 | 30>(30)
  const [backtest, setBacktest] = useState<SiteValueBacktestResult | null>(null)
  const [backtestLoading, setBacktestLoading] = useState(true)
  const [backtestError, setBacktestError] = useState<string | null>(null)
  const [candidateState, setCandidateState] = useState<{
    result: SiteValueCandidateResult
    savedEnabled: boolean
  } | null>(null)
  const [candidatesLoading, setCandidatesLoading] = useState(true)
  const [candidatesError, setCandidatesError] = useState<string | null>(null)
  const [backtestDetailsOpen, setBacktestDetailsOpen] = useState(false)
  const [expandedCandidateId, setExpandedCandidateId] = useState<string | null>(null)
  const [group, setGroup] = useState<CandidateGroup>('recommend')
  const requestSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const draftEnabled = settings.site_value_auto_push_enabled === 'true'
  const pendingSave = draftEnabled !== savedAutoPushEnabled
  const busy = backtestLoading || candidatesLoading

  const runLoad = useCallback(async (targetDays: 7 | 30, requestSavedEnabled: boolean) => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const seq = ++requestSeqRef.current
    const isCurrent = () => seq === requestSeqRef.current && !controller.signal.aborted

    setBacktestLoading(true)
    setCandidatesLoading(true)
    setBacktestError(null)
    setCandidatesError(null)
    // 已生效开关变更后旧资格立即失效，避免加载失败时继续展示可自动补推。
    setCandidateState((current) => (
      current && current.savedEnabled !== requestSavedEnabled ? null : current
    ))

    const backtestTask = fetchSiteValueBacktest(targetDays, controller.signal)
      .then((result) => {
        if (isCurrent()) setBacktest(result)
      })
      .catch((error: unknown) => {
        if (isCurrent() && !isRequestAborted(error)) {
          setBacktestError(errorText(error, '回测加载失败'))
        }
      })
      .finally(() => {
        if (isCurrent()) setBacktestLoading(false)
      })
    const candidatesTask = fetchSiteValueCandidates({ days: targetDays, limit: 50 }, controller.signal)
      .then((result) => {
        if (isCurrent()) setCandidateState({ result, savedEnabled: requestSavedEnabled })
      })
      .catch((error: unknown) => {
        if (isCurrent() && !isRequestAborted(error)) {
          setCandidatesError(errorText(error, '候选加载失败'))
        }
      })
      .finally(() => {
        if (isCurrent()) setCandidatesLoading(false)
      })
    await Promise.all([backtestTask, candidatesTask])
  }, [])

  useEffect(() => {
    void runLoad(days, savedAutoPushEnabled)
  }, [days, savedAutoPushEnabled, runLoad])

  useEffect(() => () => {
    abortRef.current?.abort()
  }, [])

  const matchedBacktest = backtest && backtest.windowDays === days ? backtest : null
  const matchedCandidates = candidateState
    && candidateState.result.windowDays === days
    && candidateState.savedEnabled === savedAutoPushEnabled
    ? candidateState.result
    : null
  const candidatesMatch = Boolean(matchedCandidates)
  const recommended = useMemo(
    () => (matchedCandidates ? matchedCandidates.items.filter((item) => item.siteRecommend) : []),
    [matchedCandidates],
  )
  const observed = useMemo(
    () => (matchedCandidates
      ? matchedCandidates.items.filter((item) => !item.siteRecommend && item.manualReview)
      : []),
    [matchedCandidates],
  )

  useEffect(() => {
    if (!candidatesMatch) return
    if (group === 'recommend' && recommended.length === 0 && observed.length > 0) setGroup('observe')
    if (group === 'observe' && observed.length === 0 && recommended.length > 0) setGroup('recommend')
  }, [candidatesMatch, group, observed.length, recommended.length])

  const toggleEnabled = (checked: boolean) => {
    if (checked && !window.confirm(
      '确认开启自动补推？仅对保存后新建并公开的资讯生效，不补推历史。',
    )) return
    setSettings((current) => ({ ...current, site_value_auto_push_enabled: checked ? 'true' : 'false' }))
  }

  return (
    <div className="pb-4">
      <div className="rounded-[10px] border border-border bg-card">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 sm:px-4">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <h2 className="text-sm font-semibold">自动补推</h2>
            <Switch
              checked={draftEnabled}
              onCheckedChange={toggleEnabled}
              aria-label={draftEnabled ? '关闭选址价值自动选取' : '启用选址价值自动选取'}
            />
            <span className={`text-xs font-medium ${pendingSave ? 'text-amber-800' : 'text-foreground'}`}>
              {pendingSave
                ? `待保存：${draftEnabled ? '开启' : '关闭'}（当前已${savedAutoPushEnabled ? '开启' : '关闭'}）`
                : `已${draftEnabled ? '开启' : '关闭'}`}
            </span>
            <span className="text-xs text-muted-foreground">仅补推开启后新建并公开的资讯</span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <div
              role="group"
              aria-label="回测与候选时间范围"
              className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
            >
              {([7, 30] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={days === value}
                  onClick={() => {
                    setBacktestError(null)
                    setCandidatesError(null)
                    setDays(value)
                  }}
                  className={`h-7 rounded px-2.5 text-xs transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring ${
                    days === value
                      ? 'bg-card font-semibold text-foreground shadow-[0_1px_2px_rgba(16,24,40,0.06)]'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  近 {value} 天
                </button>
              ))}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-xs"
              disabled={busy}
              onClick={() => void runLoad(days, savedAutoPushEnabled)}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin motion-reduce:animate-none' : ''}`} />
              {busy ? '刷新中' : '刷新'}
            </Button>
          </div>
        </div>

        <div className="border-t border-border px-3 py-2 sm:px-4" aria-busy={backtestLoading}>
          {backtestError && !matchedBacktest ? (
            <ErrorLine message={backtestError} onRetry={() => void runLoad(days, savedAutoPushEnabled)} />
          ) : !matchedBacktest ? (
            <p className="text-xs text-muted-foreground" role="status">推送模拟加载中…</p>
          ) : (
            <>
              <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 ${backtestLoading ? 'opacity-60' : ''}`}>
                <span className="text-xs font-medium text-foreground" title="历史模拟，不代表实际发送">
                  推送模拟 · 截至昨日
                </span>
                <span className="text-xs">
                  原规则 <strong className="font-mono text-sm font-semibold tabular-nums">{matchedBacktest.baseCandidates}</strong>
                  {' + '}补推 <strong className="font-mono text-sm font-semibold tabular-nums">{matchedBacktest.strictIncrementOverBase}</strong>
                  {' = '}合计 <strong className="font-mono text-sm font-semibold tabular-nums">{matchedBacktest.strictUnionCandidates}</strong>
                </span>
                <button
                  type="button"
                  aria-expanded={backtestDetailsOpen}
                  aria-controls="site-value-backtest-details"
                  onClick={() => setBacktestDetailsOpen((open) => !open)}
                  className="ml-auto inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
                >
                  {backtestDetailsOpen ? '收起明细' : '查看明细'}
                  <ChevronDown
                    aria-hidden="true"
                    className={`h-3.5 w-3.5 transition-transform duration-150 motion-reduce:transition-none ${backtestDetailsOpen ? 'rotate-180' : ''}`}
                  />
                </button>
              </div>
              {backtestError && (
                <div className="mt-1.5">
                  <ErrorLine message={backtestError} onRetry={() => void runLoad(days, savedAutoPushEnabled)} />
                </div>
              )}
              {backtestDetailsOpen && (
                <BacktestDetails backtest={matchedBacktest} />
              )}
            </>
          )}
        </div>

        <div className="border-t border-border">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2 sm:px-4">
            <h2 className="text-sm font-semibold">待审核资讯</h2>
            <div role="group" aria-label="候选分组" className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5">
              {([
                { key: 'recommend' as const, label: '推荐', count: recommended.length },
                { key: 'observe' as const, label: '观察', count: observed.length },
              ]).map((option) => (
                <button
                  key={option.key}
                  type="button"
                  aria-pressed={group === option.key}
                  onClick={() => setGroup(option.key)}
                  className={`h-7 rounded px-2.5 text-xs transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring ${
                    group === option.key
                      ? 'bg-card font-semibold text-foreground shadow-[0_1px_2px_rgba(16,24,40,0.06)]'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {option.label} {option.count}
                </button>
              ))}
            </div>
            {matchedCandidates && truncationHint(matchedCandidates) && (
              <span className="break-words text-xs text-muted-foreground">
                {truncationHint(matchedCandidates)}
              </span>
            )}
            {matchedCandidates && (
              <span className="ml-auto text-xs text-muted-foreground">
                {compactDateRange(matchedCandidates.windowStart, matchedCandidates.windowEnd)}（含今天）
              </span>
            )}
          </div>

          {candidatesError && !matchedCandidates ? (
            <div className="border-t border-border px-3 py-3 sm:px-4">
              <ErrorLine message={candidatesError} onRetry={() => void runLoad(days, savedAutoPushEnabled)} />
            </div>
          ) : !matchedCandidates ? (
            <div className="border-t border-border px-3 py-3 sm:px-4" role="status">
              <p className="text-xs text-muted-foreground">候选加载中…</p>
            </div>
          ) : (
            <>
              {candidatesError && (
                <div className="border-t border-border px-3 py-2 sm:px-4">
                  <ErrorLine message={candidatesError} onRetry={() => void runLoad(days, savedAutoPushEnabled)} />
                </div>
              )}
              {matchedCandidates.items.length === 0 ? (
                <p className="border-t border-border px-3 py-6 text-center text-xs text-muted-foreground sm:px-4">
                  这个窗口暂无待审核候选。
                </p>
              ) : (
                <CandidateList
                  group={group}
                  recommended={recommended}
                  observed={observed}
                  loading={candidatesLoading}
                  expandedCandidateId={expandedCandidateId}
                  onToggleCandidate={(eventId) => {
                    setExpandedCandidateId((current) => (current === eventId ? null : eventId))
                  }}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function ErrorLine({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-red-700">
      <span className="break-words">{message}</span>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex h-7 items-center rounded-md border border-red-200 px-2 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
      >
        重试
      </button>
    </div>
  )
}

function CandidateList({
  group,
  recommended,
  observed,
  loading,
  expandedCandidateId,
  onToggleCandidate,
}: {
  group: CandidateGroup
  recommended: SiteValueCandidate[]
  observed: SiteValueCandidate[]
  loading: boolean
  expandedCandidateId: string | null
  onToggleCandidate: (eventId: string) => void
}) {
  const items = group === 'recommend' ? recommended : observed
  if (items.length === 0) {
    return (
      <p className="border-t border-border px-3 py-5 text-center text-xs text-muted-foreground sm:px-4">
        {group === 'recommend' ? '推荐组暂无候选。' : '观察组暂无候选。'}
      </p>
    )
  }
  return (
    <>
      <div className={HEADER_GRID} aria-hidden="true">
        <span />
        <span>选址分</span>
        <span>日期</span>
        <span>状态</span>
        <span />
      </div>
      <ul className={`border-t border-border sm:border-t-0 ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
        {items.map((candidate) => (
          <CandidateRow
            key={candidate.eventId}
            candidate={candidate}
            expanded={expandedCandidateId === candidate.eventId}
            onToggle={() => onToggleCandidate(candidate.eventId)}
          />
        ))}
      </ul>
    </>
  )
}

function CandidateRow({
  candidate,
  expanded,
  onToggle,
}: {
  candidate: SiteValueCandidate
  expanded: boolean
  onToggle: () => void
}) {
  const detailId = useId()
  const href = useMemo(
    () => `/admin?articleId=${encodeURIComponent(candidate.articleId)}&panel=cluster`,
    [candidate.articleId],
  )
  const assessment = candidate.assessment
  const status = candidateStatus(candidate)
  const actionStage = `${SITE_VALUE_ACTION_LABELS[assessment.action.type]} · ${SITE_VALUE_STAGE_LABELS[assessment.action.stage]}`
  const city = assessment.city.length > 0 ? assessment.city.join('、') : '城市未知'
  const risks = labelList(assessment.riskFlags, SITE_VALUE_RISK_LABELS)

  return (
    <li className="border-b border-border last:border-b-0">
      <div className={ROW_GRID}>
        <div className="min-w-0">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={detailId}
            onClick={onToggle}
            className="flex w-full items-start gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
          >
            <ChevronDown
              aria-hidden="true"
              className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${expanded ? 'rotate-180' : ''}`}
            />
            <span className="min-w-0 break-words text-sm font-semibold leading-5 text-foreground">
              {candidate.title}
            </span>
          </button>
          <div className="mt-0.5 break-words pl-5 text-xs leading-5 text-muted-foreground">
            <span>{city}</span>
            {' · '}
            <span>{actionStage}</span>
            {risks && (
              <>
                {' · '}
                <span className="text-red-700">风险：{risks}</span>
              </>
            )}
          </div>
        </div>

        <span className="hidden font-mono text-sm font-semibold leading-5 tabular-nums sm:col-start-2 sm:row-start-1 sm:block">
          {candidate.siteScore}
        </span>
        <span className="hidden text-xs leading-5 text-muted-foreground tabular-nums sm:col-start-3 sm:row-start-1 sm:block">
          {candidate.publicDateKey}
        </span>
        <div className="flex shrink-0 flex-col items-end gap-1 sm:contents">
          <span className={`text-xs leading-5 sm:col-start-4 sm:row-start-1 sm:justify-self-start ${
            status === '可自动补推' ? 'font-medium text-foreground' : 'text-muted-foreground'
          }`}>
            {status}
          </span>
          <a
            href={href}
            aria-label={`审核：${candidate.title}`}
            className="inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-border bg-card px-2 text-xs font-medium text-foreground no-underline transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring sm:col-start-5 sm:row-start-1"
          >
            审核
          </a>
        </div>
      </div>
      {expanded && <CandidateDetail id={detailId} candidate={candidate} />}
    </li>
  )
}

function CandidateDetail({ id, candidate }: { id: string; candidate: SiteValueCandidate }) {
  const assessment = candidate.assessment
  const observations = labelList(assessment.observationReasons, SITE_VALUE_OBSERVATION_LABELS)
  const risks = labelList(assessment.riskFlags, SITE_VALUE_RISK_LABELS)
  const channels = labelList(assessment.onlineChannels, SITE_VALUE_CHANNEL_LABELS)
  const recommendation = candidate.siteRecommend
    ? '人工推荐'
    : candidate.manualReview ? '人工观察' : '未推荐'
  const components = assessment.components
  return (
    <div
      id={id}
      className="border-t border-border/70 bg-muted/30 px-3 py-2.5 text-xs leading-5 sm:px-4"
    >
      <div className="grid gap-x-5 gap-y-1.5 sm:grid-cols-2">
        <div className="min-w-0 space-y-0.5">
          <p className="break-words">
            <span className="text-muted-foreground">筛查结果 </span>
            {recommendation}；自动补推规则：{candidate.autoRecommend ? '符合' : '不符合'}
          </p>
          <p className="break-words">
            <span className="text-muted-foreground">实际自动资格 </span>
            {candidate.autoEligible ? '可自动补推' : '不可自动补推'}
            {' · '}原推送门槛：{candidate.legacyPushEligible ? '已达' : '未达'}
          </p>
          <p className="break-words">
            <span className="text-muted-foreground">评估方式 </span>
            {candidate.computedOnly ? '仅本次计算（不具备自动资格）' : '已有评估记录'}
          </p>
          <p className="break-words">
            <span className="text-muted-foreground">发布日期 </span>
            {candidate.publicDateKey}
          </p>
          <p className="break-words">
            <span className="text-muted-foreground">来源 </span>
            {candidate.sourceName} · {SITE_VALUE_ENTITY_LABELS[assessment.entityType]} ·{' '}
            {SITE_VALUE_ACTION_LABELS[assessment.action.type]} / {SITE_VALUE_STAGE_LABELS[assessment.action.stage]}
          </p>
          <p className="break-words">
            <span className="text-muted-foreground">品牌/城市/项目 </span>
            {assessment.brand.join('、') || '—'} · {assessment.city.join('、') || '—'} ·{' '}
            {assessment.commercialProjects.join('、') || '—'}
          </p>
          {channels && (
            <p className="break-words">
              <span className="text-muted-foreground">线上渠道 </span>
              {channels}
            </p>
          )}
          {assessment.manualReview && observations && (
            <p className="break-words text-amber-800">
              <span>观察原因 </span>
              {observations}
            </p>
          )}
          {risks && (
            <p className="break-words text-red-700">
              <span>风险/缺失 </span>
              {risks}
            </p>
          )}
        </div>
        <div className="min-w-0 space-y-0.5">
          <p className="break-words">
            <span className="text-muted-foreground">评分 </span>
            选址分 {candidate.siteScore} · 综合分 {candidate.score} · 相关度 {candidate.relevance}
          </p>
          <p className="break-words">
            <span className="text-muted-foreground">分项评分 </span>
            品牌 {components.brand} · 城市 {components.city} · 项目 {components.project} · 动作 {components.action} · 证据 {components.evidence}
          </p>
          {assessment.rationale.length > 0 && (
            <div>
              <span className="text-muted-foreground">依据</span>
              <ul className="mt-0.5 space-y-0.5 text-muted-foreground">
                {assessment.rationale.map((line, index) => (
                  <li key={`${index}-${line}`} className="break-words">{line}</li>
                ))}
              </ul>
            </div>
          )}
          {assessment.evidence.length > 0 && (
            <p className="break-words">
              <span className="text-muted-foreground">命中证据 </span>
              {assessment.evidence.map((item) => `${EVIDENCE_FIELD_LABELS[item.field] ?? item.field}：${item.term}`).join('、')}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}

function BacktestDetails({ backtest }: { backtest: SiteValueBacktestResult }) {
  const scoreDrop = Math.max(0, backtest.baseMinScore - backtest.simpleDropMinScore)
  const manualTotal = backtest.manualForceInPublicEvents
  const strategyRows = [
    {
      key: 'base',
      name: '原规则',
      candidates: backtest.baseCandidates,
      extra: 0,
      combined: backtest.baseCandidates,
      manualOverlap: backtest.baseManualOverlap,
    },
    {
      key: 'simple',
      name: `降低${scoreDrop}分`,
      candidates: backtest.simpleDropCandidates,
      extra: Math.max(0, backtest.simpleDropCandidates - backtest.baseCandidates),
      combined: backtest.simpleDropCandidates,
      manualOverlap: backtest.simpleManualOverlap,
    },
    {
      key: 'strict',
      name: '自动补推',
      candidates: backtest.strictCandidates,
      extra: backtest.strictIncrementOverBase,
      combined: backtest.strictUnionCandidates,
      manualOverlap: backtest.strictManualOverlap,
    },
    {
      key: 'site',
      name: '人工推荐',
      candidates: backtest.siteCandidates,
      extra: backtest.siteIncrementOverBase,
      combined: backtest.unionCandidates,
      manualOverlap: backtest.siteManualOverlap,
    },
  ]

  const exclusionReasons = Object.entries(backtest.primaryExclusionReasons)
  const manualMissReasons = Object.entries(backtest.manualMissReasons)
  const hasFallback = backtest.snapshotFallbackRows > 0

  return (
    <div id="site-value-backtest-details" className="mt-2 space-y-2.5 border-t border-border/70 pt-2">
      <div className="overflow-hidden rounded-md border border-border">
        <table className="w-full table-fixed text-left text-xs" aria-label="推送策略对比">
          <caption className="sr-only">按策略对比候选、新增、合计与覆盖人工推送</caption>
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th className="w-[20%] px-2 py-1.5 font-medium">策略</th>
              <th className="w-[15%] px-2 py-1.5 font-medium">候选</th>
              <th className="w-[18%] px-2 py-1.5 font-medium">新增</th>
              <th className="w-[15%] px-2 py-1.5 font-medium">合计</th>
              <th className="px-2 py-1.5 font-medium">覆盖人工推送</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {strategyRows.map((row) => (
              <tr key={row.key}>
                <th scope="row" className="break-words px-2 py-1.5 text-left font-medium">{row.name}</th>
                <td className="px-2 py-1.5 font-mono tabular-nums">{row.candidates}</td>
                <td className="px-2 py-1.5 font-mono tabular-nums">
                  {row.extra > 0 ? `+${row.extra}` : '0'}
                </td>
                <td className="px-2 py-1.5 font-mono font-semibold tabular-nums">{row.combined}</td>
                <td className="break-words px-2 py-1.5 font-mono tabular-nums">
                  {row.manualOverlap}/{manualTotal}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="break-words text-xs leading-5 text-muted-foreground">
        合计 = 该策略与原规则合并去重后的候选数；新增 = 超出原规则的部分；覆盖人工推送 = 命中的人工推送 / 公开样本中的人工推送数。
      </p>

      <div className="grid gap-x-5 gap-y-1.5 text-xs leading-5 sm:grid-cols-2">
        <div className="min-w-0">
          <h3 className="font-medium">统计范围</h3>
          <ul className="mt-0.5 space-y-0.5 text-muted-foreground">
            <li className="break-words">统计区间：{backtest.windowStart}～{backtest.windowEnd}（近 {backtest.windowDays} 天，截至昨日）</li>
            <li className="break-words">公开资讯：{backtest.publicEvents} 条</li>
            <li className="break-words">当前启用的推送目标：{backtest.targetCount} 个</li>
            <li className="break-words">原规则门槛：综合分 {backtest.baseMinScore} / 相关度 {backtest.baseMinRelevance}</li>
            <li className="break-words">降低{scoreDrop}分参考门槛：综合分 {backtest.simpleDropMinScore} / 相关度 {backtest.simpleDropMinRelevance}</li>
            <li className="break-words">人工推送：{backtest.manualForceEvents} 条（公开样本 {backtest.manualForceInPublicEvents} 条）</li>
            {hasFallback && (
              <li className="break-words">历史记录缺少评估、按当前内容补算：{backtest.snapshotFallbackRows} 条</li>
            )}
            <li className="break-words">人工观察线索：{backtest.manualReviewCandidates} 条</li>
          </ul>
        </div>
        <div className="min-w-0">
          <h3 className="font-medium">补充明细</h3>
          <ul className="mt-0.5 space-y-0.5 text-muted-foreground">
            <li className="break-words">
              自动补推与原规则重合 {backtest.strictBaseOverlap} 条；仅原规则 {backtest.strictBaseOnly} 条；仅自动补推 {backtest.strictSiteOnly} 条
            </li>
            <li className="break-words">
              人工推荐与原规则重合 {backtest.overlapBaseAndSite} 条；仅原规则 {backtest.baseOnly} 条；仅人工推荐 {backtest.siteOnly} 条
            </li>
            <li className="break-words">
              人工推荐比降低{scoreDrop}分多覆盖 {backtest.siteIncrementOverSimple} 条；原规则与人工推荐合计比降低{scoreDrop}分多覆盖 {backtest.unionIncrementOverSimple} 条
            </li>
            <li className="break-words">
              降低{scoreDrop}分区间公开资讯 {backtest.sameBandPublicEvents} 条，其中人工推荐 {backtest.sameBandSiteRecommended} 条
            </li>
            <li className="break-words">
              人工推送遗漏：原规则 {backtest.manualMissedByBase} 条 / 降低{scoreDrop}分 {backtest.manualMissedBySimple} 条 / 人工推荐 {backtest.manualMissedBySite} 条 / 原规则与人工推荐合计 {backtest.manualMissedByUnion} 条
            </li>
            <li className="break-words">
              补回人工推送：人工推荐 {backtest.manualRecoveredBySite} 条 / 自动补推 {backtest.strictManualRecoveredBySite} 条；自动补推合计仍遗漏 {backtest.strictManualMissedByUnion} 条
            </li>
            <li className="break-words">
              预计投递：原规则 {backtest.baseDeliveriesEstimate} 次 / 原规则与人工推荐合计 {backtest.unionDeliveriesEstimate} 次；人工推荐新增 {backtest.deliveryDeltaOverBase} 次（{backtest.siteIncrementOverBase} 条 × {backtest.targetCount} 个目标）
            </li>
          </ul>
        </div>
      </div>

      {exclusionReasons.length > 0 && (
        <div className="text-xs leading-5">
          <h3 className="font-medium">未达原规则的主要原因</h3>
          <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
            {exclusionReasons.map(([reason, count]) => (
              <span key={reason} className="break-words">{EXCLUSION_REASON_LABELS[reason] ?? reason} {count}</span>
            ))}
          </div>
        </div>
      )}
      {manualMissReasons.length > 0 && (
        <div className="text-xs leading-5">
          <h3 className="font-medium">人工推送未被覆盖的原因</h3>
          <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground">
            {manualMissReasons.map(([reason, count]) => (
              <span key={reason} className="break-words">{EXCLUSION_REASON_LABELS[reason] ?? reason} {count}</span>
            ))}
          </div>
        </div>
      )}

      <div>
        <h3 className="text-xs font-semibold">口径说明</h3>
        <ul className="mt-0.5 space-y-0.5 text-xs leading-5 text-muted-foreground">
          <li className="break-words">· 按事件去重，每件事只评估一次。</li>
          <li className="break-words">· 原规则使用当前推送门槛；降低{scoreDrop}分只降低综合分门槛，相关度门槛不变。</li>
          <li className="break-words">· 自动补推只从人工推荐中按标题里的动作和地点再筛一层。</li>
          <li className="break-words">· 人工推送仅作对照，不代表正确答案。</li>
          <li className="break-words">· 以上是历史模拟，不代表实际发送；未模拟实际发送渠道、免打扰、重试和历史推送拦截。</li>
          {hasFallback && <li className="break-words">· 历史记录缺少评估时按当前内容补算。</li>}
        </ul>
      </div>

      {backtest.cases.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold">参考案例（{backtest.cases.length}）</h3>
          <div className="mt-1 max-h-80 divide-y divide-border/60 overflow-y-auto border-y border-border/60">
            {backtest.cases.map((item) => (
              <BacktestCaseRow key={item.eventId} item={item} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function BacktestCaseRow({ item }: { item: SiteValueBacktestResult['cases'][number] }) {
  const assessment = item.assessment
  const observations = labelList(assessment.observationReasons, SITE_VALUE_OBSERVATION_LABELS)
  const risks = labelList(item.riskFlags, SITE_VALUE_RISK_LABELS)
  return (
    <div className="py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-5 text-muted-foreground">
        <span>{item.publicDateKey}</span>
        <span aria-hidden="true">·</span>
        <span>综合 {item.genericScore}/{item.relevance}</span>
        <span aria-hidden="true">·</span>
        <span>选址 {item.siteScore}</span>
        {item.tags.map((tag) => (
          <span key={tag}>· {CASE_TAG_LABELS[tag] ?? tag}</span>
        ))}
      </div>
      <p className="mt-0.5 break-words font-medium leading-5">{item.title}</p>
      <p className="mt-0.5 break-words text-[11px] leading-5 text-muted-foreground">
        {item.sourceName} · {SITE_VALUE_ENTITY_LABELS[assessment.entityType]} · {SITE_VALUE_ACTION_LABELS[assessment.action.type]} / {SITE_VALUE_STAGE_LABELS[assessment.action.stage]}
        {assessment.city.length > 0 ? ` · 城市：${assessment.city.join('、')}` : ''}
        {assessment.manualReview && observations ? ` · 观察：${observations}` : ''}
        {risks ? ` · 风险：${risks}` : ''}
      </p>
      <p className="mt-0.5 break-words text-[11px] leading-5 text-muted-foreground">{assessment.rationale.at(-1)}</p>
    </div>
  )
}
