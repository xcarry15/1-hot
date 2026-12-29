'use client'

import type { Dispatch, SetStateAction } from 'react'
import type { FilterState, StepFilterKey } from './types'
import { PRIMARY_FILTER_CHIPS, type FilterChipKey } from './constants'

type FilterChip = (typeof PRIMARY_FILTER_CHIPS)[number]

const PRIMARY_FILTER_CLASS = 'flex h-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg border px-1.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:justify-start sm:gap-1.5 sm:px-3 sm:text-xs'
const SECONDARY_FILTER_CLASS = 'h-7 shrink-0 rounded-md border px-2.5 text-xs transition-colors'

interface CrawlLogFiltersProps {
  filterState: FilterState
  setFilterState: Dispatch<SetStateAction<FilterState>>
  activePrimaryFilter: FilterChipKey
  secondaryFilterChips: readonly FilterChip[]
  onOpenHumanQueue: (view: 'attention' | 'cluster_review' | 'low_confidence') => void
  filterCounts: Partial<Record<FilterChipKey, number>>
}

export function CrawlLogFilters({
  filterState,
  setFilterState,
  activePrimaryFilter,
  secondaryFilterChips,
  filterCounts,
  onOpenHumanQueue,
}: CrawlLogFiltersProps) {
  return (
    <div className="flex min-w-0 w-full flex-col gap-1">
      <div
        className="flex min-w-0 items-center gap-1 overflow-x-auto pb-0.5 overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:gap-1.5"
        role="radiogroup"
        aria-label="任务状态分类"
      >
        {PRIMARY_FILTER_CHIPS.map(chip => {
          const isAllChip = chip.key === 'all'
          const statusKey = chip.key as StepFilterKey
          const active = activePrimaryFilter === chip.key
          const count = filterCounts[chip.key]

          return (
            <button
              key={chip.key}
              type="button"
              onClick={() => chip.key === 'attention-all' ? onOpenHumanQueue('attention') : setFilterState(prev => ({
                ...prev,
                chips: isAllChip ? new Set() : new Set([statusKey]),
              }))}
              role="radio"
              aria-checked={active}
              title={chip.description}
              className={`${PRIMARY_FILTER_CLASS} ${active
                ? 'border-foreground bg-foreground font-medium text-background shadow-sm'
                : 'border-border bg-background text-muted-foreground hover:border-border-strong hover:bg-muted/50 hover:text-foreground'}`}
            >
              <span>{chip.label}</span>
              <span className={`text-[11px] tabular-nums ${active ? 'opacity-75' : 'text-muted-foreground/70'}`}>
                ({count ?? '…'})
              </span>
            </button>
          )
        })}
      </div>

      {secondaryFilterChips.length > 0 && (
        <div
          className="flex min-w-0 items-center gap-1.5 overflow-x-auto border-l-2 border-border pl-2.5 pb-0.5 overscroll-contain"
          role="radiogroup"
          aria-label="具体任务状态"
        >
          {secondaryFilterChips.map(chip => {
            const statusKey = chip.key as StepFilterKey
            const active = filterState.chips.has(statusKey)

            return (
              <button
                key={chip.key}
                type="button"
                role="radio"
                aria-checked={active}
                title={chip.description}
                onClick={() => {
                  if (chip.key === 'anomaly-review') onOpenHumanQueue('cluster_review')
                  else if (chip.key === 'anomaly-low-confidence') onOpenHumanQueue('low_confidence')
                  else setFilterState(prev => ({ ...prev, chips: new Set([statusKey]) }))
                }}
                className={`${SECONDARY_FILTER_CLASS} ${active
                  ? 'border-foreground bg-foreground text-background'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground'}`}
              >
                {chip.label} <span className="tabular-nums opacity-75">({filterCounts[chip.key] ?? 0})</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
