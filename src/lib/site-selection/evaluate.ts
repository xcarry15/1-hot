import { normalizeBrandList } from '@/lib/shared/article-codecs';
import { parseEventSubjects } from '@/contracts/event-identity';
import { isLowAnalysisConfidence } from '@/contracts/ai-confidence';
import {
  SITE_VALUE_RECOMMEND_SCORE,
  SITE_VALUE_VERSION,
  SITE_VALUE_ACTION_LABELS,
  SITE_VALUE_ENTITY_LABELS,
  SITE_VALUE_OBSERVATION_LABELS,
  SITE_VALUE_RISK_LABELS,
  SITE_VALUE_STAGE_LABELS,
  type SiteValueActionType,
  type SiteValueAssessment,
  type SiteValueComponentKey,
  type SiteValueEntityType,
  type SiteValueEvidenceItem,
  type SiteValueStage,
} from '@/contracts/site-selection';
import {
  CHANNEL_PATTERNS,
  CITY_FOLLOWING_FACILITY_PATTERN,
  CITY_NAMES,
  CLOSE_PATTERNS,
  COMMERCIAL_PROJECTS,
  COMMITMENT_PATTERNS,
  EXPAND_PATTERNS,
  EXPLICIT_COMPLETED_PATTERN,
  FACT_PATTERNS,
  GENERIC_INDUSTRY_ACTION_PATTERN,
  MALL_LEASING_PATTERN,
  MARKET_ENTRY_PATTERN,
  NEGATED_ACTION_PATTERN,
  OFFLINE_OBJECT_PATTERN,
  OFFLINE_SIGNAL_PATTERN,
  ONLINE_ONLY_PATTERN,
  ONLINE_SIGNAL_PATTERN,
  OPEN_PATTERNS,
  PLAN_CONTEXT_PATTERN,
  PLAN_PATTERNS,
  QUANTIFIED_EVIDENCE_PATTERN,
  RISK_PATTERNS,
  RUMOR_PATTERNS,
  SUSPEND_PATTERN,
  VENUE_TYPE_PATTERN,
} from './lexicon';

export interface SiteValueInput {
  title: string;
  content?: string | null;
  brand?: string | null;
  eventSubjects?: string | null;
  eventAction?: string | null;
  eventObject?: string | null;
  summary?: string | null;
  keyPoints?: string | null;
  category?: string | null;
  aiConfidence?: number | null;
  contentScore?: number | null;
  eventScore?: number | null;
  relevance?: number | null;
  isAd?: boolean | null;
  adProbability?: number | null;
}

type SourceName = 'title' | 'content' | 'ai';

interface ActionEvidence {
  text: string;
  positiveText: string;
  open: string[];
  close: string[];
  expand: string[];
  commitment: string[];
  planned: string[];
  rumor: string[];
  fact: string[];
  negated: string[];
  explicitCompleted: boolean;
  hasPositive: boolean;
  hasAny: boolean;
}

const MAX_CONTENT_CHARS = 12_000;
const MAX_EVIDENCE_ITEMS = 32;

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function matchPatterns(text: string, patterns: ReadonlyArray<readonly [string, RegExp]>): string[] {
  return patterns.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
}

function splitSentences(text: string): string[] {
  return text.split(/[\n。！？!?；;]+/u).map((item) => item.trim()).filter(Boolean);
}

function splitClauses(sentence: string): string[] {
  return sentence.split(/[，,]+/u).map((item) => item.trim()).filter(Boolean);
}

function containsCity(text: string, city: string): boolean {
  let index = text.indexOf(city);
  while (index !== -1) {
    const after = text.slice(index + city.length);
    if (!CITY_FOLLOWING_FACILITY_PATTERN.test(after)) return true;
    index = text.indexOf(city, index + city.length);
  }
  return false;
}

function extractCities(text: string): string[] {
  const cities: string[] = [];
  for (const city of CITY_NAMES) {
    if (containsCity(text, city)) cities.push(city);
  }
  return cities;
}

function extractProjects(text: string): string[] {
  return COMMERCIAL_PROJECTS.filter((project) => text.includes(project));
}

function stripBrandTokens(text: string, brands: readonly string[]): string {
  let result = text;
  for (const brand of brands) {
    if (brand.length < 2) continue;
    result = result.split(brand).join(' ');
  }
  return result;
}

function parseKeyPoints(value: string | null | undefined): string {
  if (!value) return '';
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string').join('\n') : value;
  } catch {
    return value;
  }
}

function canonicalAiAction(action: string): { type: SiteValueActionType; stage: SiteValueStage } | null {
  if (!action) return null;
  if (/计划开店|计划关店/u.test(action)) {
    return { type: action.includes('关') ? 'close' : 'open', stage: 'planned' };
  }
  if (/关闭门店|关店/u.test(action)) return { type: 'close', stage: 'fact' };
  if (/正式开店|开店|开设/u.test(action)) return { type: 'open', stage: 'fact' };
  if (/扩张|拓展|拓店/u.test(action)) return { type: 'expand', stage: 'unknown' };
  return null;
}

function directionalType(type: SiteValueActionType): 'entry' | 'exit' | null {
  if (type === 'open' || type === 'expand') return 'entry';
  if (type === 'close') return 'exit';
  return null;
}

function extractActionEvidence(text: string): ActionEvidence {
  const negated: string[] = [];
  const positiveText = text.replace(new RegExp(NEGATED_ACTION_PATTERN.source, 'gu'), (match) => {
    negated.push(match);
    return ' ';
  });
  const open = matchPatterns(positiveText, OPEN_PATTERNS);
  const close = matchPatterns(positiveText, CLOSE_PATTERNS);
  const rawExpand = matchPatterns(positiveText, EXPAND_PATTERNS);
  const expand = /门店|店铺|连锁|加盟|首店|新店|开店|开设|商场|购物中心/u.test(text) ? rawExpand : [];
  const commitment = matchPatterns(positiveText, COMMITMENT_PATTERNS);
  const planned = uniqueStrings([
    ...matchPatterns(positiveText, PLAN_PATTERNS),
    ...(PLAN_CONTEXT_PATTERN.test(positiveText) ? ['计划语境'] : []),
  ]);
  const rumor = matchPatterns(positiveText, RUMOR_PATTERNS);
  const fact = matchPatterns(positiveText, FACT_PATTERNS);
  const explicitCompleted = EXPLICIT_COMPLETED_PATTERN.test(positiveText);
  const hasPositive = open.length + close.length + expand.length + commitment.length > 0;
  return {
    text,
    positiveText,
    open,
    close,
    expand,
    commitment,
    planned,
    rumor,
    fact,
    negated,
    explicitCompleted,
    hasPositive,
    hasAny: hasPositive || negated.length > 0 || rumor.length > 0,
  };
}

function hasBrandToken(text: string, brands: readonly string[]): boolean {
  return brands.some((brand) => brand.length > 0 && text.includes(brand));
}

function collectCoreContentClauses(
  rawText: string,
  brands: readonly string[],
  eventObject: string,
): string[] {
  const clauses: string[] = [];
  for (const sentence of splitSentences(rawText)) {
    const sanitized = sentence.replace(new RegExp(GENERIC_INDUSTRY_ACTION_PATTERN.source, 'gu'), ' ');
    const sentenceHasSubject = hasBrandToken(sanitized, brands)
      || (eventObject.length >= 2 && sanitized.includes(eventObject));
    if (!sentenceHasSubject) continue;
    for (const clause of splitClauses(sanitized)) {
      const evidence = extractActionEvidence(clause);
      if (!evidence.hasAny) continue;
      const localSubject = hasBrandToken(clause, brands)
        || (eventObject.length >= 2 && clause.includes(eventObject));
      const localPlace = extractCities(stripBrandTokens(clause, brands)).length > 0
        || extractProjects(clause).length > 0
        || VENUE_TYPE_PATTERN.test(clause)
        || OFFLINE_OBJECT_PATTERN.test(clause);
      if (!localSubject && !localPlace) continue;
      clauses.push(clause);
    }
  }
  return uniqueStrings(clauses);
}

function collectSubjectLocalClauses(
  rawText: string,
  brands: readonly string[],
  eventObject: string,
): string[] {
  const clauses: string[] = [];
  for (const sentence of splitSentences(rawText)) {
    for (const clause of splitClauses(sentence)) {
      if (hasBrandToken(clause, brands) || (eventObject.length >= 2 && clause.includes(eventObject))) {
        clauses.push(clause);
      }
    }
  }
  return uniqueStrings(clauses);
}

function resolveEntityType(input: {
  actionType: SiteValueActionType;
  onlineChannels: string[];
  allText: string;
  offlineText: string;
  venueType: boolean;
  projects: string[];
}): SiteValueEntityType {
  const hasOnline = input.onlineChannels.length > 0
    || ONLINE_SIGNAL_PATTERN.test(input.allText)
    || ONLINE_ONLY_PATTERN.test(input.allText);
  const hasOffline = input.actionType !== 'unknown'
    || OFFLINE_SIGNAL_PATTERN.test(input.offlineText)
    || input.venueType
    || input.projects.length > 0;
  if (hasOffline && hasOnline) return 'hybrid';
  if (hasOffline) return 'offline';
  if (ONLINE_ONLY_PATTERN.test(input.allText) || hasOnline) return 'online';
  return 'unknown';
}

export function evaluateSiteValue(input: SiteValueInput): SiteValueAssessment {
  const title = (input.title ?? '').trim();
  const content = (input.content ?? '').slice(0, MAX_CONTENT_CHARS);
  const eventObject = (input.eventObject ?? '').trim();
  const eventAction = (input.eventAction ?? '').trim();
  const summaryText = [input.summary ?? '', parseKeyPoints(input.keyPoints)].filter(Boolean).join('\n');
  const aiIdentityText = [
    eventAction,
    eventObject,
    input.eventSubjects ?? '',
    input.summary ?? '',
    parseKeyPoints(input.keyPoints),
    input.category ?? '',
  ].filter(Boolean).join('\n');
  const allText = [title, content, aiIdentityText].filter(Boolean).join('\n');
  const titleObjectText = [title, eventObject].filter(Boolean).join('\n');

  const evidence: SiteValueEvidenceItem[] = [];
  const pushEvidence = (field: SiteValueEvidenceItem['field'], source: SourceName, term: string) => {
    if (evidence.length >= MAX_EVIDENCE_ITEMS) return;
    if (evidence.some((item) => item.field === field && item.source === source && item.term === term)) return;
    evidence.push({ field, source, term });
  };

  const rawBrands = normalizeBrandList(input.brand);
  const subjectFallback = rawBrands.length === 0 ? parseEventSubjects(input.eventSubjects ?? '[]') : [];
  const brands = uniqueStrings([...rawBrands, ...subjectFallback]).slice(0, 4);
  for (const brand of brands) pushEvidence('brand', 'ai', brand);

  const titleEvidence = extractActionEvidence(title);
  const objectEvidence = extractActionEvidence(eventObject);
  const coreContentClauses = collectCoreContentClauses(
    [summaryText, content].filter(Boolean).join('\n'),
    brands,
    eventObject,
  );
  const contentText = coreContentClauses.join('\n');
  const contentEvidence = extractActionEvidence(contentText);

  const aiAction = canonicalAiAction(eventAction);
  const aiNegated = new RegExp(NEGATED_ACTION_PATTERN.source, 'u').test(eventAction);
  let selectedEvidence: ActionEvidence;
  let selectedSource: SourceName = 'title';
  let actionType: SiteValueActionType = 'unknown';
  let aiFallbackUsed = false;

  if (titleEvidence.hasAny) {
    selectedEvidence = titleEvidence;
  } else if (contentEvidence.hasAny) {
    selectedEvidence = contentEvidence;
    selectedSource = 'content';
  } else if (objectEvidence.hasAny) {
    selectedEvidence = objectEvidence;
    selectedSource = 'ai';
  } else if (aiNegated) {
    selectedEvidence = extractActionEvidence(eventAction);
    selectedSource = 'ai';
  } else {
    const hasExplicitObject = OFFLINE_OBJECT_PATTERN.test(titleObjectText)
      || extractProjects(titleObjectText).length > 0
      || VENUE_TYPE_PATTERN.test(titleObjectText);
    if (aiAction && hasExplicitObject && brands.length > 0) {
      aiFallbackUsed = true;
      selectedEvidence = {
        text: eventAction,
        positiveText: eventAction,
        open: aiAction.type === 'open' ? [aiAction.type] : [],
        close: aiAction.type === 'close' ? [aiAction.type] : [],
        expand: aiAction.type === 'expand' ? [aiAction.type] : [],
        commitment: [],
        planned: aiAction.stage === 'planned' ? ['AI计划'] : [],
        rumor: [],
        fact: aiAction.stage === 'fact' ? ['AI事实'] : [],
        negated: [],
        explicitCompleted: false,
        hasPositive: aiAction.type === 'open' || aiAction.type === 'close' || aiAction.type === 'expand',
        hasAny: true,
      };
      selectedSource = 'ai';
    } else {
      selectedEvidence = extractActionEvidence('');
    }
  }

  const actionScopeText = selectedEvidence.text || titleObjectText;
  const negatedAction = selectedEvidence.negated.length > 0 && !selectedEvidence.hasPositive;
  const hasOpen = selectedEvidence.open.length + selectedEvidence.commitment.length > 0;
  const hasClose = selectedEvidence.close.length > 0;
  const hasExpand = selectedEvidence.expand.length > 0;
  let actionConflict = false;
  if ((hasOpen && hasClose) || (hasClose && hasExpand)) {
    actionConflict = true;
  } else if (hasOpen) {
    actionType = 'open';
  } else if (hasExpand) {
    actionType = 'expand';
  } else if (hasClose) {
    actionType = 'close';
  } else if (aiFallbackUsed && aiAction) {
    actionType = aiAction.type;
  }

  let stage: SiteValueStage = 'unknown';
  let stageConflict = false;
  const hasPlan = selectedEvidence.planned.length > 0 || selectedEvidence.commitment.length > 0;
  if (selectedEvidence.rumor.length > 0) {
    if (selectedEvidence.explicitCompleted || hasPlan || selectedEvidence.fact.length > 0) {
      stage = 'unknown';
      stageConflict = true;
    } else {
      stage = 'rumored';
    }
  } else if (selectedEvidence.explicitCompleted) {
    stage = 'fact';
  } else if (hasPlan) {
    stage = 'planned';
  } else if (selectedEvidence.fact.length > 0) {
    stage = 'fact';
  } else if (aiAction && directionalType(actionType) === directionalType(aiAction.type)) {
    stage = aiAction.stage;
  }
  actionConflict = actionConflict || stageConflict;
  if (actionConflict || negatedAction) actionType = actionType === 'close' && !negatedAction ? 'close' : 'unknown';

  // 标题与 eventObject 分别溯源；eventObject 属于 AI 字段，不得把其城市/项目/动作标成 title。
  const titleStripped = stripBrandTokens(title, brands).replace(new RegExp(NEGATED_ACTION_PATTERN.source, 'gu'), ' ');
  const objectStripped = stripBrandTokens(eventObject, brands).replace(new RegExp(NEGATED_ACTION_PATTERN.source, 'gu'), ' ');
  const titleOnlyCities = extractCities(titleStripped);
  const objectOnlyCities = extractCities(objectStripped);
  const titleObjectCities = uniqueStrings([...titleOnlyCities, ...objectOnlyCities]);
  const compatibleLocationClauses = coreContentClauses.filter((clause) => {
    if (actionType === 'unknown') return true;
    const clauseEvidence = extractActionEvidence(clause);
    if (actionType === 'open') return clauseEvidence.open.length + clauseEvidence.commitment.length > 0;
    if (actionType === 'close') return clauseEvidence.close.length > 0;
    if (actionType === 'expand') return clauseEvidence.expand.length > 0;
    return true;
  });
  const locationText = stripBrandTokens(compatibleLocationClauses.join('\n'), brands);
  const cities = titleObjectCities.length > 0
    ? titleObjectCities
    : extractCities(locationText);
  const cityConflict = cities.length > 1;
  for (const city of cities) {
    const source: SourceName = titleOnlyCities.includes(city)
      ? 'title'
      : objectOnlyCities.includes(city)
        ? 'ai'
        : 'content';
    pushEvidence('city', source, city);
  }
  const cityConflictSource: SourceName = titleObjectCities.length > 1
    ? (titleOnlyCities.length > 1 ? 'title' : 'ai')
    : 'content';

  const titleOnlyProjects = extractProjects(titleStripped);
  const objectOnlyProjects = extractProjects(objectStripped);
  const titleObjectProjects = uniqueStrings([...titleOnlyProjects, ...objectOnlyProjects]);
  const titleOnlyVenue = VENUE_TYPE_PATTERN.test(titleStripped);
  const objectOnlyVenue = VENUE_TYPE_PATTERN.test(objectStripped);
  const titleObjectVenue = titleOnlyVenue || objectOnlyVenue;
  const projects = titleObjectProjects.length > 0
    ? titleObjectProjects
    : extractProjects(locationText);
  const venueType = titleObjectVenue || VENUE_TYPE_PATTERN.test(locationText);
  for (const project of projects) {
    const source: SourceName = titleOnlyProjects.includes(project)
      ? 'title'
      : objectOnlyProjects.includes(project)
        ? 'ai'
        : 'content';
    pushEvidence('project', source, project);
  }
  if (venueType) {
    const source: SourceName = titleOnlyVenue ? 'title' : objectOnlyVenue ? 'ai' : 'content';
    pushEvidence('project', source, '商业场所类型');
  }

  const action = {
    type: actionType,
    stage,
    fact: stage === 'fact' ? true : stage === 'planned' ? false : null,
    conflict: actionConflict,
    terms: uniqueStrings([
      ...selectedEvidence.open,
      ...selectedEvidence.close,
      ...selectedEvidence.expand,
      ...selectedEvidence.commitment,
      ...selectedEvidence.planned,
      ...selectedEvidence.fact,
      ...selectedEvidence.rumor,
      ...(negatedAction ? ['否定动作'] : []),
    ]).slice(0, 8),
  };
  if (action.terms.length > 0) {
    for (const term of action.terms) pushEvidence('action', selectedSource, term);
  }

  const onlineChannels: string[] = [];
  for (const [channel, patterns] of CHANNEL_PATTERNS) {
    const matched = patterns.filter(([, pattern]) => pattern.test(allText));
    if (matched.length === 0) continue;
    onlineChannels.push(channel);
    const source: SourceName = patterns.some(([, pattern]) => pattern.test(title))
      ? 'title'
      : patterns.some(([, pattern]) => pattern.test(eventObject))
        ? 'ai'
        : patterns.some(([, pattern]) => pattern.test(content))
          ? 'content'
          : 'ai';
    pushEvidence('channel', source, matched[0]?.[0] ?? channel);
  }

  const offlineScopedText = [
    titleObjectText,
    selectedEvidence.text,
    locationText,
  ].filter(Boolean).join('\n').replace(/(?:没有|无|暂无|未有)(?:线下|实体)(?:门店|店|业务|渠道)?/gu, ' ');
  const entityType = resolveEntityType({
    actionType: action.type,
    onlineChannels,
    allText,
    offlineText: offlineScopedText,
    venueType,
    projects,
  });
  pushEvidence('entity', 'ai', SITE_VALUE_ENTITY_LABELS[entityType]);

  const riskFlags: string[] = [];
  const addRisk = (flag: string, field: SiteValueEvidenceItem['field'] = 'risk', term = flag) => {
    if (!riskFlags.includes(flag)) riskFlags.push(flag);
    pushEvidence(field, 'ai', term);
  };
  const aiConfidence = typeof input.aiConfidence === 'number' ? input.aiConfidence : null;
  const isAdRisk = input.isAd === true || (typeof input.adProbability === 'number' && input.adProbability >= 50);
  if (isAdRisk) addRisk('ad', 'risk', '广告判定');
  if (aiConfidence == null) riskFlags.push('confidence_unknown');
  else if (isLowAnalysisConfidence({ aiStatus: 'done', aiConfidence })) riskFlags.push('low_confidence');
  if (brands.length === 0) riskFlags.push('missing_brand');
  if (brands.length > 1) riskFlags.push('multi_brand');
  if (cities.length === 0) riskFlags.push('missing_city');
  if (cityConflict) riskFlags.push('city_conflict');
  if (action.type === 'unknown' && !negatedAction && selectedEvidence.rumor.length === 0) riskFlags.push('missing_action');
  if (actionConflict) riskFlags.push('action_conflict');
  if (selectedEvidence.rumor.length > 0) riskFlags.push('rumor');
  if (negatedAction) riskFlags.push('negated_action');
  if (entityType === 'online') riskFlags.push('online_only');
  if (entityType === 'unknown') riskFlags.push('entity_unknown');
  for (const [risk, patterns] of RISK_PATTERNS) {
    const matched = patterns.filter(([, pattern]) => pattern.test(allText));
    if (matched.length === 0) continue;
    riskFlags.push(risk);
    const source: SourceName = patterns.some(([, pattern]) => pattern.test(title))
      ? 'title'
      : patterns.some(([, pattern]) => pattern.test(content))
        ? 'content'
        : 'ai';
    pushEvidence('risk', source, matched[0]?.[0] ?? risk);
  }
  if (riskFlags.includes('missing_brand')) pushEvidence('risk', 'ai', '品牌缺失');
  if (riskFlags.includes('missing_city')) pushEvidence('risk', 'ai', '城市缺失');
  if (riskFlags.includes('missing_action')) pushEvidence('risk', 'ai', '开关店动作缺失');
  if (riskFlags.includes('city_conflict')) pushEvidence('risk', cityConflictSource, '城市冲突');
  if (riskFlags.includes('action_conflict')) pushEvidence('risk', 'ai', '动作/阶段冲突');
  if (riskFlags.includes('negated_action')) pushEvidence('risk', 'ai', '否定动作');
  if (riskFlags.includes('online_only')) pushEvidence('risk', 'ai', '纯线上/无线下');
  if (riskFlags.includes('entity_unknown')) pushEvidence('risk', 'ai', '实体属性未知');
  if (riskFlags.includes('confidence_unknown')) pushEvidence('risk', 'ai', '置信度缺失');
  else if (riskFlags.includes('low_confidence')) pushEvidence('risk', 'ai', '置信度偏低');

  const brandScore = brands.length === 0 ? 0 : brands.length === 1 ? 15 : 10;
  const cityScore = cities.length === 0 ? 0 : cities.length === 1 ? 20 : 0;
  const projectScore = projects.length > 0 ? 15 : venueType ? 8 : 0;
  let actionScore = 0;
  if (negatedAction) {
    actionScore = 0;
  } else if (actionConflict) {
    actionScore = 6;
  } else if (action.type === 'open' || action.type === 'expand') {
    actionScore = action.stage === 'fact' ? 30 : action.stage === 'planned' ? 25 : action.stage === 'rumored' ? 10 : 15;
  } else if (action.type === 'close') {
    actionScore = action.stage === 'fact' ? 16 : action.stage === 'planned' ? 12 : action.stage === 'rumored' ? 5 : 8;
  }
  const subjects = parseEventSubjects(input.eventSubjects ?? '[]');
  const completeIdentity = subjects.length > 0 && Boolean((input.eventAction ?? '').trim()) && Boolean((input.eventObject ?? '').trim());
  const evidenceScore = (completeIdentity ? 4 : 0)
    + (aiConfidence != null && aiConfidence >= 85 ? 4 : aiConfidence != null && aiConfidence >= 70 ? 2 : 0)
    + (QUANTIFIED_EVIDENCE_PATTERN.test(allText) ? 2 : 0);
  const components: Record<SiteValueComponentKey, number> = {
    brand: brandScore,
    city: cityScore,
    project: projectScore,
    action: actionScore,
    evidence: evidenceScore,
  };
  let penalty = 0;
  if (riskFlags.includes('ad')) penalty += 30;
  if (riskFlags.includes('rumor')) penalty += 20;
  if (riskFlags.includes('negated_action')) penalty += 15;
  if (riskFlags.includes('city_conflict')) penalty += 20;
  if (riskFlags.includes('action_conflict')) penalty += 15;
  if (riskFlags.includes('low_confidence') || riskFlags.includes('confidence_unknown')) penalty += 12;
  if (riskFlags.includes('legal_compliance')) penalty += 12;
  if (riskFlags.includes('financial_distress')) penalty += 15;
  if (riskFlags.includes('reputation')) penalty += 10;
  if (riskFlags.includes('online_only')) penalty += 20;
  if (riskFlags.includes('entity_unknown')) penalty += 10;
  const rawTotal = Object.values(components).reduce((sum, value) => sum + value, 0);
  const score = Math.max(0, Math.min(100, rawTotal - penalty));
  const blockingRisk = riskFlags.some((flag) => (
    flag === 'ad' || flag === 'rumor' || flag === 'negated_action' || flag === 'low_confidence' || flag === 'confidence_unknown'
    || flag === 'city_conflict' || flag === 'action_conflict' || flag === 'legal_compliance'
    || flag === 'financial_distress' || flag === 'reputation' || flag === 'online_only' || flag === 'entity_unknown'
  ));
  const recommend = !blockingRisk
    && brands.length > 0
    && cities.length === 1
    && !actionConflict
    && !negatedAction
    && (entityType === 'offline' || entityType === 'hybrid')
    && (action.type === 'open' || action.type === 'expand')
    && (action.stage === 'fact' || action.stage === 'planned')
    && score >= SITE_VALUE_RECOMMEND_SCORE;

  // 严格自动补推规则：原标题自身必须直接给出线下开店/扩张动作与地点/项目（品牌城市已剔除），
  // 不接受仅 eventObject、正文、评分或品牌名中的城市，并排除疑似关店/暂停营业及计划-事实矛盾。
  const subjectLocalContentClauses = collectSubjectLocalClauses(
    [summaryText, content].filter(Boolean).join('\n'),
    brands,
    eventObject,
  );
  const contentSuspicionOrNegation = subjectLocalContentClauses.some((clause) => {
    const clauseEvidence = extractActionEvidence(clause);
    return clauseEvidence.close.length > 0
      || clauseEvidence.negated.length > 0
      || SUSPEND_PATTERN.test(clauseEvidence.positiveText);
  });
  const titleSuspicionOrNegation = titleEvidence.close.length > 0
    || titleEvidence.negated.length > 0
    || SUSPEND_PATTERN.test(titleEvidence.positiveText)
    || SUSPEND_PATTERN.test(title);
  const titleDirectAction = titleEvidence.hasPositive
    && titleEvidence.open.length + titleEvidence.commitment.length > 0
    && titleEvidence.close.length === 0;
  const titleDirectLocation = titleOnlyCities.length > 0 || titleOnlyProjects.length > 0 || titleOnlyVenue;
  const planFactConflict = action.stage === 'planned'
    && (contentEvidence.explicitCompleted || contentEvidence.fact.length > 0);
  const autoRecommend = recommend
    && titleDirectAction
    && titleDirectLocation
    && !titleSuspicionOrNegation
    && !contentSuspicionOrNegation
    && !planFactConflict
    && (action.type === 'open' || action.type === 'expand')
    && (action.stage === 'fact' || action.stage === 'planned');

  const observationReasons: string[] = [];
  const notAdOrOnline = !isAdRisk && entityType !== 'online';
  if (notAdOrOnline
    && (action.type === 'close' || selectedEvidence.close.length > 0)
    && (brands.length > 0 || cities.length > 0 || projects.length > 0 || venueType)
    && (action.stage === 'fact' || action.stage === 'planned')) {
    observationReasons.push('store_closure');
  }
  if (notAdOrOnline
    && brands.length === 0
    && (venueType || projects.length > 0)
    && (action.type === 'open' || MALL_LEASING_PATTERN.test(actionScopeText))) {
    observationReasons.push('venue_leasing_without_brand');
  }
  if (notAdOrOnline
    && (action.type === 'expand' || MARKET_ENTRY_PATTERN.test(actionScopeText))
    && (brands.length > 0 || cities.length > 0 || projects.length > 0 || venueType)
    && !actionConflict
    && !negatedAction) {
    observationReasons.push('market_entry_expansion');
  }
  if (cityConflict || actionConflict || selectedEvidence.rumor.length > 0) {
    observationReasons.push('conflict_uncertain');
  }
  const uniqueObservationReasons = uniqueStrings(observationReasons);
  const manualReview = !recommend && uniqueObservationReasons.length > 0;

  const actionLabel = SITE_VALUE_ACTION_LABELS[action.type];
  const stageLabel = SITE_VALUE_STAGE_LABELS[action.stage];
  const rationale = [
    brands.length > 0 ? `品牌：${brands.join('、')}` : '品牌：未知',
    cities.length === 0 ? '城市：未知' : `城市：${cities.join('、')}`,
    projects.length > 0 ? `商业项目：${projects.join('、')}` : venueType ? '商业场所：通用购物场所' : '商业项目：未识别',
    `实体属性：${SITE_VALUE_ENTITY_LABELS[entityType]}`,
    action.type === 'unknown' ? '动作：未识别' : `动作：${actionLabel}（${stageLabel}）`,
    onlineChannels.length > 0 ? `线上渠道：${onlineChannels.length} 类（不计分）` : '线上渠道：未识别',
    riskFlags.length > 0 ? `风险/缺失：${riskFlags.map((flag) => SITE_VALUE_RISK_LABELS[flag] ?? flag).join('、')}` : '风险：未发现明显风险',
    uniqueObservationReasons.length > 0 ? `人工观察：${uniqueObservationReasons.map((reason) => SITE_VALUE_OBSERVATION_LABELS[reason] ?? reason).join('、')}` : '',
    `自动补推规则：${autoRecommend ? '符合（仍需开关、水位与安全门禁）' : '不符合（仅保留人工推荐候选）'}`,
    `评分：${components.brand}+${components.city}+${components.project}+${components.action}+${components.evidence}-${penalty}=${score}`,
  ].filter(Boolean);

  return {
    version: SITE_VALUE_VERSION,
    score,
    recommend,
    autoRecommend,
    manualReview,
    observationReasons: uniqueObservationReasons,
    entityType,
    brand: brands,
    city: cities,
    commercialProjects: projects,
    venueType,
    action,
    onlineChannels,
    riskFlags: uniqueStrings(riskFlags),
    components,
    evidence: evidence.slice(0, MAX_EVIDENCE_ITEMS),
    rationale,
  };
}
