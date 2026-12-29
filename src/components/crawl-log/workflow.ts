export type WorkflowStage = 'collect' | 'process' | 'ai' | 'cluster' | 'push';
export type WorkflowAction = WorkflowStage | 'all';

export const WORKFLOW_STAGES: readonly WorkflowStage[] = ['collect', 'process', 'ai', 'cluster', 'push'];
export const WORKFLOW_STAGE_LABELS: Record<WorkflowStage, string> = {
  collect: '采集',
  process: '处理',
  ai: 'AI',
  cluster: '聚类',
  push: '推送',
};
export const WORKFLOW_SINGLE_STAGES: Record<WorkflowStage, WorkflowStage[]> = {
  collect: ['collect'],
  process: ['process', 'ai', 'cluster'],
  cluster: ['cluster'],
  ai: ['ai', 'cluster'],
  push: ['push'],
};

export const WORKBENCH_STEP_BUTTON_CLASS = 'h-8 w-full px-1 text-xs sm:w-[56px] sm:px-2';
export const WORKBENCH_TOGGLE_CLASS = 'flex h-7 cursor-pointer select-none items-center justify-center gap-1 rounded-md border border-border bg-background px-1.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground sm:h-8 sm:px-2';
export const WORKBENCH_SWITCH_CLASS = 'scale-75 origin-center';
export const WORKBENCH_ACTION_CLASS = 'h-8 w-full gap-1 px-2 text-xs sm:w-auto sm:px-2.5';
export const WORKBENCH_PRIMARY_ACTION_CLASS = `${WORKBENCH_ACTION_CLASS} whitespace-nowrap font-medium`;
