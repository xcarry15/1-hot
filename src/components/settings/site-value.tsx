'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, BarChart3, ExternalLink, RefreshCw, Target } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Switch } from '@/components/ui/switch'
import type { SiteValueBacktestResult, SiteValueCandidate, SiteValueCandidateResult } from '@/contracts/site-selection'
import {
  SITE_VALUE_ACTION_LABELS,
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
}

const EXCLUSION_REASON_LABELS: Record<string, string> = {
  ineligible_or_source: '安全门禁/来源不可用',
  ad: '广告/软文',
  relevance_below_threshold: '相关度未达配置门槛',
  online_only: '纯线上/无线下实体',
  negated_action: '动作被否定/取消',
  action_conflict: '动作或阶段冲突',
  rumor: '传闻/未证实',
  low_confidence: 'AI 置信度偏低/缺失',
  city_conflict: '多城市/城市冲突',
  missing_action: '无开关店/拓展动作',
  no_store_action: '无开关店/拓展动作',
  missing_city: '缺城市',
  missing_brand: '缺品牌',
  legal_risk: '法律/监管风险',
  financial_risk: '财务/经营风险',
  reputation_risk: '舆情/口碑风险',
  closure_only: '仅关店线索',
  entity_unknown: '实体属性未知',
  score_below_threshold: '选址分不足',
  other: '其他',
}

const CASE_TAG_LABELS: Record<string, string> = {
  manual_force: '人工强推',
  site: '宽松规则推荐',
  strict_auto: '严格自动规则',
  base_miss: '旧门槛未过',
  simple_drop_miss: '简单降分未过',
  site_increment_over_base: '较旧门槛新增',
  manual_recovered_by_site: '补回旧门槛遗漏',
  base_only: '仅旧门槛',
  same_band_public: '同档公开',
  site_not_recommended: '选址未推荐',
  manual_observation: '人工观察',
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

export default function SiteValuePanel({ settings, setSettings }: Props) {
  const [days, setDays] = useState<7 | 30>(30)
  const [backtest, setBacktest] = useState<SiteValueBacktestResult | null>(null)
  const [backtestLoading, setBacktestLoading] = useState(false)
  const [backtestError, setBacktestError] = useState<string | null>(null)
  const [candidateResult, setCandidates] = useState<SiteValueCandidateResult | null>(null)
  const [candidatesLoading, setCandidatesLoading] = useState(false)
  const [candidatesError, setCandidatesError] = useState<string | null>(null)
  const enabled = settings.site_value_auto_push_enabled === 'true'

  const loadBacktest = useCallback(async (signal?: AbortSignal) => {
    setBacktestLoading(true)
    setBacktestError(null)
    try {
      setBacktest(await fetchSiteValueBacktest(days, signal))
    } catch (error) {
      if (isRequestAborted(error)) return
      setBacktestError(errorText(error, '回测加载失败'))
    } finally {
      if (!signal?.aborted) setBacktestLoading(false)
    }
  }, [days])

  const loadCandidates = useCallback(async (signal?: AbortSignal) => {
    setCandidatesLoading(true)
    setCandidatesError(null)
    try {
      setCandidates(await fetchSiteValueCandidates({ days, limit: 50 }, signal))
    } catch (error) {
      if (isRequestAborted(error)) return
      setCandidatesError(errorText(error, '候选加载失败'))
    } finally {
      if (!signal?.aborted) setCandidatesLoading(false)
    }
  }, [days])

  useEffect(() => {
    const controller = new AbortController()
    void loadBacktest(controller.signal)
    return () => controller.abort()
  }, [loadBacktest])

  useEffect(() => {
    const controller = new AbortController()
    void loadCandidates(controller.signal)
    return () => controller.abort()
  }, [loadCandidates])

  const toggleEnabled = (checked: boolean) => {
    if (checked && !window.confirm(
      '启用后，仅对保存后新建且公开的未来事件按选址价值规则参与自动推送候选；现有历史事件不会补推，仍需通过聚类审核、非广告、来源与技术忽略等安全门禁。确认启用？',
    )) return
    setSettings((current) => ({ ...current, site_value_auto_push_enabled: checked ? 'true' : 'false' }))
  }

  return (
    <div className="space-y-4 pb-4">
      <Card className="py-0">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
            <Target className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-semibold">选址价值策略</span>
            <Badge variant={enabled ? 'default' : 'secondary'}>{enabled ? '已启用自动选取' : '影子评估（不影响自动推送）'}</Badge>
            <Switch
              checked={enabled}
              onCheckedChange={toggleEnabled}
              aria-label={enabled ? '关闭选址价值自动选取' : '启用选址价值自动选取'}
              className="ml-auto origin-right scale-90"
            />
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            默认影子评估：新分析文章会保存可解释评估供详情查看、历史回测与人工补推候选；只有在此显式启用并保存后，后续新建且公开的推荐事件才可进入自动推送候选。通用评分、人工校准、聚类审核、非广告、来源与技术忽略等安全门禁保持有效；关闭后恢复原推送策略，不补推历史。
          </p>
          {enabled && (
            <div className="flex items-center gap-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              保存后生效：只影响之后新建且公开的事件；未保存的开关不会影响线上推送。
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="py-0">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
            <BarChart3 className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-semibold">历史回测与案例对照</span>
            <div className="ml-auto flex items-center gap-1.5">
              {([7, 30] as const).map((value) => (
                <Button
                  key={value}
                  type="button"
                  size="sm"
                  variant={days === value ? 'default' : 'outline'}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setDays(value)}
                >
                  近 {value} 天
                </Button>
              ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2.5 text-xs"
                disabled={backtestLoading}
                onClick={() => { void loadBacktest(); void loadCandidates() }}
              >
                <RefreshCw className={`h-3 w-3 ${backtestLoading ? 'animate-spin' : ''}`} />刷新
              </Button>
            </div>
          </div>
          {backtestError && <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{backtestError}</p>}
          {backtestLoading && !backtest ? (
            <p className="py-6 text-center text-xs text-muted-foreground">正在读取近期公开事件并计算…</p>
          ) : backtest ? (
            <>
              <p className="text-[11px] text-muted-foreground">
                窗口 {backtest.windowStart}～{backtest.windowEnd} · 按 Event 去重 · 当前启用目标 {backtest.targetCount} 个 · 缺失 AI 快照回退 {backtest.snapshotFallbackRows} 条
              </p>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Metric label="公开 Event" value={backtest.publicEvents} />
                <Metric label={`旧门槛(${backtest.baseMinScore}/${backtest.baseMinRelevance})`} value={backtest.baseCandidates} />
                <Metric label={`简单降分(${backtest.simpleDropMinScore}/${backtest.simpleDropMinRelevance})`} value={backtest.simpleDropCandidates} />
                <Metric label="严格自动规则候选" value={backtest.strictCandidates} note={`宽松人工规则 ${backtest.siteCandidates}`} />
                <Metric label="严格规则新增" value={backtest.strictIncrementOverBase} />
                <Metric label="旧门槛+严格并集" value={backtest.strictUnionCandidates} note={`基准内重合 ${backtest.strictBaseOverlap}`} />
                <Metric label="严格公开人工补回" value={backtest.strictManualRecoveredBySite} note={`严格并集仍遗漏 ${backtest.strictManualMissedByUnion}`} />
                <Metric label="宽松人工规则候选" value={backtest.siteCandidates} note={`人工观察 ${backtest.manualReviewCandidates}`} />
                <Metric label="旧门槛+宽松并集" value={backtest.unionCandidates} note={`基准内重合 ${backtest.overlapBaseAndSite}`} />
                <Metric label="宽松较旧门槛新增" value={backtest.siteIncrementOverBase} />
                <Metric label="宽松并集较简单降分新增" value={backtest.unionIncrementOverSimple} note={`选址较简单降分 ${backtest.siteIncrementOverSimple}`} />
                <Metric label="人工强推（总体）" value={backtest.manualForceEvents} note={`公开样本交集 ${backtest.manualForceInPublicEvents}`} />
                <Metric label="人工重合（公开样本） 旧/简单/宽松/严格" value={`${backtest.baseManualOverlap}/${backtest.simpleManualOverlap}/${backtest.siteManualOverlap}/${backtest.strictManualOverlap}`} note={`分母为公开样本 ${backtest.manualForceInPublicEvents}`} />
                <Metric label="公开人工补回（旧门槛遗漏）" value={`${backtest.manualRecoveredBySite}/${backtest.strictManualRecoveredBySite}`} note={`宽松遗漏 ${backtest.manualMissedByUnion} · 严格遗漏 ${backtest.strictManualMissedByUnion}`} />
                <Metric label="同档公开" value={backtest.sameBandPublicEvents} note={`选址推荐 ${backtest.sameBandSiteRecommended}`} />
                <Metric label="投递增量估算" value={backtest.deliveryDeltaOverBase} note={`新增×${backtest.targetCount}目标；并集 ${backtest.unionDeliveriesEstimate} vs 基准 ${backtest.baseDeliveriesEstimate}`} />
              </div>
              {Object.keys(backtest.primaryExclusionReasons).length > 0 && (
                <div className="rounded border border-border bg-muted/15 px-3 py-2 text-[11px] leading-5 text-muted-foreground">
                  公开事件排除原因（按主因去重）：{Object.entries(backtest.primaryExclusionReasons).map(([reason, count]) => `${EXCLUSION_REASON_LABELS[reason] ?? reason} ${count}`).join(' · ')}
                </div>
              )}
              {Object.keys(backtest.manualMissReasons).length > 0 && (
                <div className="rounded border border-border bg-muted/15 px-3 py-2 text-[11px] leading-5 text-muted-foreground">
                  公开人工强推未被并集覆盖原因：{Object.entries(backtest.manualMissReasons).map(([reason, count]) => `${EXCLUSION_REASON_LABELS[reason] ?? reason} ${count}`).join(' · ')}
                </div>
              )}
              <details className="rounded border border-border bg-muted/15 px-3 py-2 text-[11px] text-muted-foreground">
                <summary className="cursor-pointer text-xs text-foreground">模拟边界与口径</summary>
                <ul className="mt-1.5 space-y-1 leading-5">
                  {backtest.notes.map((note) => <li key={note}>· {note}</li>)}
                </ul>
              </details>
              {backtest.cases.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold">案例对照（{backtest.cases.length}）</h3>
                  <div className="max-h-80 space-y-1.5 overflow-y-auto pr-1">
                    {backtest.cases.map((item) => (
                      <div key={item.eventId} className="rounded border border-border px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">{item.publicDateKey}</Badge>
                          <Badge variant="outline" className="h-5 px-1.5 text-[10px]">综合 {item.genericScore}/{item.relevance}</Badge>
                          <Badge variant={item.siteRecommend ? 'default' : 'secondary'} className="h-5 px-1.5 text-[10px]">宽松 {item.siteScore}</Badge>
                          {item.autoRecommend && <Badge variant="default" className="h-5 px-1.5 text-[10px]">严格自动规则</Badge>}
                          {item.tags.map((tag) => (
                            <Badge key={tag} variant="outline" className="h-5 px-1.5 text-[10px]">{CASE_TAG_LABELS[tag] ?? tag}</Badge>
                          ))}
                        </div>
                        <p className="mt-1 font-medium leading-5">{item.title}</p>
                        <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
                          {item.sourceName} · {SITE_VALUE_ENTITY_LABELS[item.assessment.entityType]} · {SITE_VALUE_ACTION_LABELS[item.assessment.action.type]} / {SITE_VALUE_STAGE_LABELS[item.assessment.action.stage]}
                          {item.assessment.city.length > 0 ? ` · 城市：${item.assessment.city.join('、')}` : ''}
                          {item.assessment.manualReview ? ` · 观察：${item.assessment.observationReasons.map((reason) => SITE_VALUE_OBSERVATION_LABELS[reason] ?? reason).join('、')}` : ''}
                          {item.riskFlags.length > 0 ? ` · 风险：${item.riskFlags.map((flag) => SITE_VALUE_RISK_LABELS[flag] ?? flag).join('、')}` : ''}
                        </p>
                        <p className="mt-0.5 break-words text-[11px] leading-5 text-muted-foreground">{item.assessment.rationale.at(-1)}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : null}
        </CardContent>
      </Card>

      <Card className="py-0">
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
            <span className="text-sm font-semibold">人工补推候选（宽松人工规则）</span>
            <span className="text-[11px] text-muted-foreground">仅展示近 {days} 天公开未推送、通过安全门禁且宽松人工规则推荐或人工观察的 Event；已发送、部分成功与目标成功记录会被排除，正常失败重试保留。自动补推另需严格规则与实际自动资格，均需打开详情人工确认后使用原有强制推送</span>
            <Button type="button" size="sm" variant="outline" className="ml-auto h-7 gap-1 px-2.5 text-xs" disabled={candidatesLoading} onClick={() => void loadCandidates()}>
              <RefreshCw className={`h-3 w-3 ${candidatesLoading ? 'animate-spin' : ''}`} />刷新候选
            </Button>
          </div>
          {candidatesError && <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{candidatesError}</p>}
          {candidatesLoading && !candidateResult ? (
            <p className="py-6 text-center text-xs text-muted-foreground">正在计算近期候选…</p>
          ) : candidateResult ? (
            <>
              <p className="text-[11px] leading-5 text-muted-foreground">
                窗口 {candidateResult.windowStart}～{candidateResult.windowEnd} · 已扫描最新 {candidateResult.scannedEvents} 条公开未推送 Event
                {candidateResult.scanTruncated ? `（超过扫描上限 ${candidateResult.scanLimit}，仅覆盖最新 ${candidateResult.scanLimit} 条，其余未检查）` : ''}
                {' · '}符合条件 {candidateResult.eligibleCandidates} 条 · 当前展示 {candidateResult.items.length} 条
                {candidateResult.displayTruncated ? `（受展示上限 ${candidateResult.displayLimit} 截断，其余未显示）` : ''}
              </p>
              {candidateResult.items.length > 0 ? (
                <div className="max-h-[32rem] space-y-3 overflow-y-auto pr-1">
                  {candidateResult.items.filter((candidate) => candidate.siteRecommend).length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold">规则推荐候选（优先真正新增；实际自动资格以卡片标记为准）</h3>
                      {candidateResult.items.filter((candidate) => candidate.siteRecommend).map((candidate) => (
                        <CandidateRow key={candidate.eventId} candidate={candidate} />
                      ))}
                    </div>
                  )}
                  {candidateResult.items.filter((candidate) => !candidate.siteRecommend && candidate.manualReview).length > 0 && (
                    <div className="space-y-1.5">
                      <h3 className="text-xs font-semibold">人工观察线索（不计入自动推荐）</h3>
                      {candidateResult.items.filter((candidate) => !candidate.siteRecommend && candidate.manualReview).map((candidate) => (
                        <CandidateRow key={candidate.eventId} candidate={candidate} />
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <p className="rounded border border-dashed border-border py-6 text-center text-xs text-muted-foreground">当前窗口暂无选址价值推荐或人工观察候选。</p>
              )}
            </>
          ) : null}
        </CardContent>
      </Card>
    </div>
  )
}

function Metric({ label, value, note }: { label: string; value: string | number; note?: string }) {
  return (
    <div className="rounded border border-border bg-card px-3 py-2">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="mt-0.5 font-mono text-base font-semibold tabular-nums">{value}</div>
      {note && <div className="mt-0.5 text-[10px] text-muted-foreground">{note}</div>}
    </div>
  )
}

function CandidateRow({ candidate }: { candidate: SiteValueCandidate }) {
  const href = useMemo(() => `/admin?articleId=${encodeURIComponent(candidate.articleId)}&panel=cluster`, [candidate.articleId])
  return (
    <div className="rounded border border-border px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge className="h-5 px-1.5 text-[10px]">宽松 {candidate.siteScore}</Badge>
        <Badge variant={candidate.siteRecommend ? 'default' : 'secondary'} className="h-5 px-1.5 text-[10px]">{candidate.siteRecommend ? '宽松人工推荐' : '人工观察'}</Badge>
        <Badge variant={candidate.autoRecommend ? 'default' : 'outline'} className="h-5 px-1.5 text-[10px]">{candidate.autoRecommend ? '严格自动规则：符合' : '严格自动规则：不符合'}</Badge>
        <Badge variant={candidate.autoEligible ? 'default' : 'outline'} className="h-5 px-1.5 text-[10px]">{candidate.autoEligible ? '实际自动资格：是' : '实际自动资格：否'}</Badge>
        {candidate.computedOnly && <Badge variant="outline" className="h-5 px-1.5 text-[10px]">仅本次计算</Badge>}
        {candidate.siteRecommend && !candidate.legacyPushEligible && <Badge className="h-5 px-1.5 text-[10px]">新增候选</Badge>}
        {candidate.legacyPushEligible && <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">已达通用门槛</Badge>}
        <Badge variant="outline" className="h-5 px-1.5 text-[10px]">综合 {candidate.score}/{candidate.relevance}</Badge>
        <span className="text-[11px] text-muted-foreground">{candidate.publicDateKey}</span>
        <a href={href} className="ml-auto inline-flex items-center gap-1 font-medium text-blue-700 underline-offset-2 hover:underline">
          打开详情审核<ExternalLink className="h-3 w-3" />
        </a>
      </div>
      <p className="mt-1 font-medium leading-5">{candidate.title}</p>
      <p className="mt-0.5 text-[11px] leading-5 text-muted-foreground">
        {candidate.sourceName} · {SITE_VALUE_ENTITY_LABELS[candidate.assessment.entityType]} · {SITE_VALUE_ACTION_LABELS[candidate.assessment.action.type]} / {SITE_VALUE_STAGE_LABELS[candidate.assessment.action.stage]}
        {candidate.assessment.city.length > 0 ? ` · 城市：${candidate.assessment.city.join('、')}` : ''}
        {candidate.assessment.commercialProjects.length > 0 ? ` · 项目：${candidate.assessment.commercialProjects.join('、')}` : ''}
      </p>
      {candidate.assessment.manualReview && candidate.assessment.observationReasons.length > 0 && (
        <p className="mt-0.5 text-[11px] text-amber-800">
          观察：{candidate.assessment.observationReasons.map((reason) => SITE_VALUE_OBSERVATION_LABELS[reason] ?? reason).join('、')}
        </p>
      )}
      {candidate.assessment.riskFlags.length > 0 && (
        <p className="mt-0.5 text-[11px] text-amber-800">
          风险/缺失：{candidate.assessment.riskFlags.map((flag) => SITE_VALUE_RISK_LABELS[flag] ?? flag).join('、')}
        </p>
      )}
      <p className="mt-0.5 break-words text-[11px] leading-5 text-muted-foreground">{candidate.assessment.rationale.at(-1)}</p>
    </div>
  )
}
