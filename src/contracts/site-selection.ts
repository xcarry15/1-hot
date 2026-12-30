/** 选址价值评估契约（影子评估、回测、推送候选共用）。 */

export const SITE_VALUE_VERSION = 'site-value-v4' as const;
export const SITE_VALUE_RECOMMEND_SCORE = 70;

export type SiteValueActionType = 'open' | 'close' | 'expand' | 'unknown';
export type SiteValueStage = 'fact' | 'planned' | 'rumored' | 'unknown';
export type SiteValueEntityType = 'offline' | 'online' | 'hybrid' | 'unknown';

export const SITE_VALUE_COMPONENT_LABELS = {
  brand: '品牌',
  city: '城市',
  project: '商业项目/场所',
  action: '开店/关店/拓展动作',
  evidence: '证据与置信度',
} as const;

export type SiteValueComponentKey = keyof typeof SITE_VALUE_COMPONENT_LABELS;

export const SITE_VALUE_ACTION_LABELS: Record<SiteValueActionType, string> = {
  open: '开店/开业',
  close: '关店/闭店',
  expand: '网络扩张',
  unknown: '未知动作',
};

export const SITE_VALUE_STAGE_LABELS: Record<SiteValueStage, string> = {
  fact: '明确事实',
  planned: '计划/拟推进',
  rumored: '传闻/未证实',
  unknown: '阶段未知',
};

export const SITE_VALUE_ENTITY_LABELS: Record<SiteValueEntityType, string> = {
  offline: '实体',
  online: '线上',
  hybrid: '线上+实体混合',
  unknown: '未知',
};

export const SITE_VALUE_CHANNEL_LABELS: Record<string, string> = {
  official_site: '官网/官方商城',
  mini_program: '小程序',
  app: 'App',
  ecommerce: '电商旗舰店/平台店',
  delivery: '外卖/即时零售',
  livestream: '直播电商',
  social: '公众号/社交渠道',
};

export const SITE_VALUE_RISK_LABELS: Record<string, string> = {
  ad: '广告/软文风险',
  rumor: '传闻/未证实',
  negated_action: '动作被否定/取消',
  low_confidence: 'AI 置信度偏低',
  confidence_unknown: 'AI 置信度缺失',
  city_conflict: '城市冲突/多城市',
  action_conflict: '动作或阶段冲突',
  legal_compliance: '监管/法律风险',
  financial_distress: '财务/经营风险',
  reputation: '舆情/口碑风险',
  online_only: '纯线上/无线下实体',
  entity_unknown: '实体属性不确定',
  missing_brand: '品牌缺失',
  missing_city: '城市缺失',
  missing_action: '开关店动作缺失',
  multi_brand: '多品牌主体',
};

export const SITE_VALUE_OBSERVATION_LABELS: Record<string, string> = {
  store_closure: '关店/撤店线索',
  venue_leasing_without_brand: '商业项目招商/开业（无品牌）',
  market_entry_expansion: '市场进入/扩张线索',
  conflict_uncertain: '动作/城市冲突或不确定',
};

export interface SiteValueEvidenceItem {
  field: 'brand' | 'city' | 'project' | 'action' | 'channel' | 'risk' | 'entity';
  source: 'ai' | 'title' | 'content';
  term: string;
}

export interface SiteValueAssessment {
  version: string;
  score: number;
  /** 宽松人工筛选规则推荐；保留 v3 召回，可进入人工补推候选。 */
  recommend: boolean;
  /** 独立更严的自动补推规则资格：须原标题直接支持线下动作及对应地点/项目，非实际发送门禁。 */
  autoRecommend: boolean;
  /** 不计入自动推荐、但适合人工查看的高价值线索（关店、无品牌商业项目、市场进入等）。 */
  manualReview: boolean;
  observationReasons: string[];
  entityType: SiteValueEntityType;
  brand: string[];
  city: string[];
  commercialProjects: string[];
  venueType: boolean;
  action: {
    type: SiteValueActionType;
    stage: SiteValueStage;
    fact: boolean | null;
    conflict: boolean;
    terms: string[];
  };
  onlineChannels: string[];
  riskFlags: string[];
  components: Record<SiteValueComponentKey, number>;
  evidence: SiteValueEvidenceItem[];
  rationale: string[];
}

export interface SiteValueBacktestCase {
  eventId: string;
  articleId: string;
  title: string;
  sourceName: string;
  publicDateKey: string;
  inPublicUniverse: boolean;
  manualPush: boolean;
  genericScore: number;
  relevance: number;
  siteScore: number;
  siteRecommend: boolean;
  /** 独立严格自动补推规则是否命中（仍非实际发送资格）。 */
  autoRecommend: boolean;
  manualReview: boolean;
  baseEligible: boolean;
  simpleDropEligible: boolean;
  riskFlags: string[];
  tags: string[];
  assessment: SiteValueAssessment;
}

export interface SiteValueBacktestResult {
  windowDays: number;
  windowStart: string;
  windowEnd: string;
  targetCount: number;
  baseMinScore: number;
  baseMinRelevance: number;
  simpleDropMinScore: number;
  simpleDropMinRelevance: number;
  publicEvents: number;
  manualForceEvents: number;
  manualForceInPublicEvents: number;
  baseCandidates: number;
  simpleDropCandidates: number;
  siteCandidates: number;
  unionCandidates: number;
  siteIncrementOverBase: number;
  siteIncrementOverSimple: number;
  unionIncrementOverSimple: number;
  /** 独立更严自动补推规则候选（公开样本）。 */
  strictCandidates: number;
  strictUnionCandidates: number;
  strictIncrementOverBase: number;
  strictBaseOverlap: number;
  strictBaseOnly: number;
  strictSiteOnly: number;
  strictManualOverlap: number;
  strictManualRecoveredBySite: number;
  strictManualMissedByUnion: number;
  baseManualOverlap: number;
  simpleManualOverlap: number;
  siteManualOverlap: number;
  manualRecoveredBySite: number;
  manualMissedByBase: number;
  manualMissedBySimple: number;
  manualMissedBySite: number;
  manualMissedByUnion: number;
  sameBandPublicEvents: number;
  sameBandSiteRecommended: number;
  overlapBaseAndSite: number;
  baseOnly: number;
  siteOnly: number;
  manualReviewCandidates: number;
  deliveryDeltaOverBase: number;
  baseDeliveriesEstimate: number;
  unionDeliveriesEstimate: number;
  snapshotFallbackRows: number;
  primaryExclusionReasons: Record<string, number>;
  manualMissReasons: Record<string, number>;
  cases: SiteValueBacktestCase[];
  notes: string[];
}

export interface SiteValueCandidate {
  eventId: string;
  articleId: string;
  title: string;
  sourceName: string;
  publicDateKey: string;
  score: number;
  relevance: number;
  siteScore: number;
  /** 宽松人工筛选规则推荐；不代表已满足自动补充的开关、水位、版本与安全门禁。 */
  siteRecommend: boolean;
  /** 独立严格自动补推规则资格；仍不代表实际开关/水位/存储版本与安全门禁已满足。 */
  autoRecommend: boolean;
  /** 实际自动补充资格：同时满足严格自动规则、开关、启用水位、当前存储版本/评估与全部安全门禁。 */
  autoEligible: boolean;
  /** 过去文章没有当前版本存储评估，仅供本次候选计算展示，绝不视为自动资格。 */
  computedOnly: boolean;
  manualReview: boolean;
  legacyPushEligible: boolean;
  assessment: SiteValueAssessment;
}

export interface SiteValueCandidateResult {
  windowDays: number;
  windowStart: string;
  windowEnd: string;
  scanLimit: number;
  displayLimit: number;
  scannedEvents: number;
  scanTruncated: boolean;
  eligibleCandidates: number;
  displayTruncated: boolean;
  items: SiteValueCandidate[];
}
