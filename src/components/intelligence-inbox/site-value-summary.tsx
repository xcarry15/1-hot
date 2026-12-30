'use client';

import type { SiteValueAssessment } from '@/contracts/site-selection';
import {
  SITE_VALUE_ACTION_LABELS,
  SITE_VALUE_CHANNEL_LABELS,
  SITE_VALUE_COMPONENT_LABELS,
  SITE_VALUE_ENTITY_LABELS,
  SITE_VALUE_OBSERVATION_LABELS,
  SITE_VALUE_RISK_LABELS,
  SITE_VALUE_STAGE_LABELS,
} from '@/contracts/site-selection';
import { WORKSPACE_SURFACE_CLASS } from './styles';

export function SiteValueSummary({ assessment, compact = false }: { assessment: SiteValueAssessment; compact?: boolean }) {
  const componentEntries = Object.entries(assessment.components) as Array<[keyof typeof SITE_VALUE_COMPONENT_LABELS, number]>;
  return (
    <section className={WORKSPACE_SURFACE_CLASS}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold">选址价值评估</h2>
          <p className="mt-0.5 text-[11px] text-muted-foreground">影子规则评估 · {assessment.version}；宽松人工推荐保留筛选召回，严格自动规则与实际推进资格分开校验</p>
        </div>
        <span className={`ml-auto rounded px-2 py-0.5 text-xs font-semibold tabular-nums ${assessment.recommend ? 'bg-emerald-50 text-emerald-700' : assessment.manualReview ? 'bg-amber-50 text-amber-800' : 'bg-muted text-muted-foreground'}`}>
          {assessment.score} 分 · {assessment.recommend ? '规则推荐' : assessment.manualReview ? '人工观察线索' : '暂不推荐'}
        </span>
      </div>
      <div className={`space-y-3 px-4 py-3 text-xs ${compact ? '' : 'sm:grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:gap-x-5 sm:space-y-0'}`}>
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            <MetaTag label="严格自动规则" value={assessment.autoRecommend ? '符合（仍需开关、水位与门禁）' : '不符合'} />
            <MetaTag label="实体" value={SITE_VALUE_ENTITY_LABELS[assessment.entityType]} />
            <MetaTag label="类型" value={SITE_VALUE_ACTION_LABELS[assessment.action.type]} />
            <MetaTag label="阶段" value={SITE_VALUE_STAGE_LABELS[assessment.action.stage]} />
            <MetaTag label="品牌" value={assessment.brand.join('、') || '未知'} />
            <MetaTag label="城市" value={assessment.city.join('、') || '未知'} />
            <MetaTag label="商业项目" value={assessment.commercialProjects.join('、') || (assessment.venueType ? '通用商业场所' : '未识别')} />
            {assessment.onlineChannels.length > 0 && (
              <MetaTag label="线上渠道" value={assessment.onlineChannels.map((item) => SITE_VALUE_CHANNEL_LABELS[item] ?? item).join('、')} />
            )}
          </div>
          {assessment.manualReview && assessment.observationReasons.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[11px] text-muted-foreground">人工观察</span>
              {assessment.observationReasons.map((reason) => (
                <span key={reason} className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800">
                  {SITE_VALUE_OBSERVATION_LABELS[reason] ?? reason}
                </span>
              ))}
            </div>
          )}
          {assessment.riskFlags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[11px] text-muted-foreground">风险/缺失</span>
              {assessment.riskFlags.map((flag) => (
                <span key={flag} className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] text-amber-800">
                  {SITE_VALUE_RISK_LABELS[flag] ?? flag}
                </span>
              ))}
            </div>
          )}
          <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5">
            {componentEntries.map(([key, value]) => (
              <div key={key} className="rounded border border-border/70 bg-muted/20 px-2 py-1.5">
                <div className="text-[10px] text-muted-foreground">{SITE_VALUE_COMPONENT_LABELS[key]}</div>
                <div className="font-mono text-xs font-semibold tabular-nums">{value}</div>
              </div>
            ))}
          </div>
        </div>
        <div className="min-w-0 space-y-2">
          <ul className="space-y-1 text-[11px] leading-5 text-muted-foreground">
            {assessment.rationale.map((item) => <li key={item} className="break-words">{item}</li>)}
          </ul>
          {assessment.evidence.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[11px] text-muted-foreground">依据</span>
              {assessment.evidence.slice(0, 16).map((item) => (
                <span key={`${item.field}:${item.source}:${item.term}`} className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {item.field}:{item.term}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function MetaTag({ label, value }: { label: string; value: string }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1 rounded border border-border/70 bg-card px-1.5 py-0.5">
      <span className="shrink-0 text-[10px] text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate font-medium" title={value}>{value}</span>
    </span>
  );
}
