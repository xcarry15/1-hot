import { describe, expect, it } from 'vitest';
import { evaluateSiteValue, type SiteValueInput } from '@/lib/site-selection/evaluate';
import { runSiteValueBacktest, type SiteValueBacktestRow } from '@/lib/site-selection/backtest';
import { buildSiteValueInputFromSnapshot } from '@/lib/site-selection/input';

function baseInput(overrides: Partial<SiteValueInput> = {}): SiteValueInput {
  return {
    title: '测试品牌正式开业',
    content: '测试品牌已在上海万象城正式开业，并上线微信小程序，门店数量达到10家。',
    brand: '["测试品牌"]',
    eventSubjects: '["测试品牌"]',
    eventAction: '正式开店',
    eventObject: '上海万象城新店',
    summary: '测试品牌在上海开设新店。',
    keyPoints: '["上海新店开业"]',
    category: '零售',
    aiConfidence: 90,
    contentScore: 80,
    eventScore: 75,
    relevance: 80,
    isAd: false,
    adProbability: 5,
    ...overrides,
  };
}

function row(eventId: string, overrides: Partial<SiteValueBacktestRow> = {}): SiteValueBacktestRow {
  return {
    eventId,
    articleId: `article-${eventId}`,
    title: `标题-${eventId}`,
    sourceName: '测试来源',
    publicDateKey: '2026-12-29',
    score: 60,
    relevance: 60,
    isAd: false,
    eligible: true,
    inPublicUniverse: true,
    manualPush: false,
    snapshotFallback: false,
    input: baseInput(),
    ...overrides,
  };
}

describe('选址价值确定性评估', () => {
  it('事实开店识别品牌、城市、商业项目、实体属性与线上渠道证据并推荐', () => {
    const result = evaluateSiteValue(baseInput());
    expect(result.version).toBe('site-value-v4');
    expect(result.action).toMatchObject({ type: 'open', stage: 'fact', fact: true, conflict: false });
    expect(result.entityType).toBe('hybrid');
    expect(result.brand).toEqual(['测试品牌']);
    expect(result.city).toEqual(['上海']);
    expect(result.commercialProjects).toContain('万象城');
    expect(result.onlineChannels).toContain('mini_program');
    expect(result.score).toBe(90);
    expect(result.recommend).toBe(true);
    // 严格自动规则要求原标题自身直接给地点/项目；此处城市只在 eventObject/正文，不能算标题直证。
    expect(result.autoRecommend).toBe(false);
    expect(result.evidence.some((item) => item.field === 'city' && item.term === '上海')).toBe(true);
  });

  it('线上渠道不贡献分数：同事实线下开业加不加线上渠道得分相同', () => {
    const offline = evaluateSiteValue(baseInput({
      content: '测试品牌已在上海万象城正式开门营业，门店数量达到10家。',
      keyPoints: '["上海新店开业"]',
    }));
    const hybrid = evaluateSiteValue(baseInput());
    expect(offline.entityType).toBe('offline');
    expect(hybrid.entityType).toBe('hybrid');
    expect(offline.score).toBe(hybrid.score);
    expect(hybrid.components).not.toHaveProperty('channel');
  });

  it('纯线上、证据否定、风险信号和证据冲突均不自动推荐', () => {
    const pureOnline = evaluateSiteValue(baseInput({
      title: '测试线上品牌完成融资',
      content: '纯线上电商品牌通过天猫旗舰店和小程序销售，没有线下门店。',
      eventAction: '融资',
      eventObject: '融资',
      summary: '纯线上品牌融资。',
      keyPoints: '["纯线上销售"]',
    }));
    expect(pureOnline.entityType).toBe('online');
    expect(pureOnline.riskFlags).toContain('online_only');
    expect(pureOnline.recommend).toBe(false);

    const negated = evaluateSiteValue(baseInput({
      title: '测试品牌否认计划在上海开店',
      content: '测试品牌否认计划在上海开店。',
      eventAction: '计划开店',
      eventObject: '上海新店',
      summary: '否认开店。',
      keyPoints: '["否认开店计划"]',
    }));
    expect(negated.riskFlags).toContain('negated_action');
    expect(negated.recommend).toBe(false);

    const conflict = evaluateSiteValue(baseInput({
      title: '测试品牌上海门店关闭后又计划开店',
      content: '上海门店已关闭，同时计划明年再开店。',
      eventAction: '',
      eventObject: '上海门店',
      summary: '关闭后又计划开店。',
    }));
    expect(conflict.action.conflict).toBe(true);
    expect(conflict.riskFlags).toContain('action_conflict');
    expect(conflict.recommend).toBe(false);
    expect(conflict.manualReview).toBe(true);
    expect(conflict.observationReasons).toContain('conflict_uncertain');

    const cityConflict = evaluateSiteValue(baseInput({
      title: '测试品牌上海深圳新店开业',
      content: '测试品牌分别在上海和深圳开设新店。',
      eventObject: '上海深圳新店',
    }));
    expect(cityConflict.city.length).toBeGreaterThan(1);
    expect(cityConflict.riskFlags).toContain('city_conflict');
    expect(cityConflict.recommend).toBe(false);
    expect(cityConflict.manualReview).toBe(true);
    expect(cityConflict.observationReasons).toContain('conflict_uncertain');

    const missingCity = evaluateSiteValue(baseInput({
      title: '测试品牌正式开业',
      content: '测试品牌正式开业并上线小程序。',
      eventObject: '新店',
      summary: '测试品牌开业。',
      keyPoints: '["新店开业"]',
    }));
    expect(missingCity.riskFlags).toContain('missing_city');
    expect(missingCity.recommend).toBe(false);

    const missingBrand = evaluateSiteValue(baseInput({ brand: '[]', eventSubjects: '[]' }));
    expect(missingBrand.riskFlags).toContain('missing_brand');
    expect(missingBrand.recommend).toBe(false);

    const rumor = evaluateSiteValue(baseInput({
      title: '传闻测试品牌计划在杭州开店',
      content: '据传测试品牌计划在杭州开店。',
      eventAction: '计划开店',
      eventObject: '杭州新店',
      summary: '传闻计划开店。',
      keyPoints: '["传闻计划开店"]',
    }));
    expect(rumor.riskFlags).toContain('rumor');
    expect(rumor.recommend).toBe(false);

    const ad = evaluateSiteValue(baseInput({ isAd: true, adProbability: 90 }));
    expect(ad.riskFlags).toContain('ad');
    expect(ad.recommend).toBe(false);

    const legal = evaluateSiteValue(baseInput({ content: '测试品牌在上海开业，但曾因处罚被约谈。' }));
    expect(legal.riskFlags).toContain('legal_compliance');
    expect(legal.recommend).toBe(false);
  });

  it('区分计划与事实：文本确定性证据优先于 AI 粗动作，日时/计划并存按事实展示', () => {
    const plannedAiFact = evaluateSiteValue(baseInput({
      title: '测试品牌计划明年在杭州开店',
      content: '测试品牌计划明年在杭州新增10家门店。',
      eventAction: '开店',
      eventObject: '杭州新店',
      summary: '计划明年开店。',
      keyPoints: '["计划新增10家门店"]',
    }));
    expect(plannedAiFact.action.stage).toBe('planned');
    expect(plannedAiFact.action.fact).toBe(false);
    expect(plannedAiFact.action.conflict).toBe(false);

    const factAiPlan = evaluateSiteValue(baseInput({
      title: '测试品牌正式在杭州开业',
      content: '测试品牌已在杭州万象城正式开业，门店数量达到10家。',
      eventAction: '计划开店',
      eventObject: '杭州新店',
      summary: '已在杭州开业。',
      keyPoints: '["杭州新店正式开业"]',
    }));
    expect(factAiPlan.action.stage).toBe('fact');
    expect(factAiPlan.action.fact).toBe(true);
    expect(factAiPlan.action.conflict).toBe(false);
    expect(factAiPlan.recommend).toBe(true);

    const both = evaluateSiteValue(baseInput({
      title: '测试品牌已在杭州开业并计划继续开店',
      content: '测试品牌已在杭州正式开业3家，计划明年新增10家门店。',
      eventAction: '计划开店',
      eventObject: '杭州新店',
      summary: '已开业并计划扩张。',
      keyPoints: '["已开业3家，计划新增10家门店"]',
    }));
    expect(both.action.stage).toBe('fact');
    expect(both.action.conflict).toBe(false);
    expect(both.recommend).toBe(true);
  });

  it('品牌名或媒体名中的城市词不干扰事件城市识别', () => {
    const result = evaluateSiteValue(baseInput({
      title: '上海测试品牌在杭州正式开业',
      content: '上海测试品牌在杭州万象城正式开业，门店数量达到10家。',
      brand: '["上海测试品牌"]',
      eventSubjects: '["上海测试品牌"]',
      eventObject: '杭州新店',
      summary: '上海测试品牌杭州新店开业。',
      keyPoints: '["杭州新店开业"]',
    }));
    expect(result.city).toEqual(['杭州']);
    expect(result.riskFlags).not.toContain('city_conflict');
    expect(result.recommend).toBe(true);

    const media = evaluateSiteValue(baseInput({
      title: '测试品牌杭州正式开业',
      content: '北京商报讯，测试品牌在杭州万象城正式开业。',
      eventObject: '杭州新店',
      summary: '杭州新店开业。',
      keyPoints: '["杭州新店开业"]',
    }));
    expect(media.city).toEqual(['杭州']);
    expect(media.riskFlags).not.toContain('city_conflict');
  });

  it('高价值线索单列人工观察：关店、无品牌商业项目、市场进入扩张', () => {
    const closure = evaluateSiteValue(baseInput({
      title: '测试品牌关闭上海门店',
      content: '测试品牌已关闭上海多家门店。',
      eventAction: '关闭门店',
      eventObject: '上海门店',
      summary: '上海门店关闭。',
      keyPoints: '["关闭上海门店"]',
    }));
    expect(closure.action.type).toBe('close');
    expect(closure.recommend).toBe(false);
    expect(closure.manualReview).toBe(true);
    expect(closure.observationReasons).toContain('store_closure');

    const venue = evaluateSiteValue(baseInput({
      title: '杭州万象城正式开业',
      content: '杭州万象城正式开业，多个品牌签约入驻。',
      brand: '[]',
      eventSubjects: '[]',
      eventAction: '',
      eventObject: '万象城',
      summary: '万象城开业并招商。',
      keyPoints: '["万象城开业"]',
    }));
    expect(venue.recommend).toBe(false);
    expect(venue.manualReview).toBe(true);
    expect(venue.observationReasons).toContain('venue_leasing_without_brand');

    const marketEntry = evaluateSiteValue(baseInput({
      title: '测试品牌进军华东市场，计划新增门店',
      content: '测试品牌进军华东市场，计划明年新增10家门店。',
      eventAction: '',
      eventObject: '华东市场',
      summary: '进军华东市场。',
      keyPoints: '["计划新增10家门店"]',
    }));
    expect(marketEntry.recommend).toBe(false);
    expect(marketEntry.manualReview).toBe(true);
    expect(marketEntry.observationReasons).toContain('market_entry_expansion');
  });

  it('标题/事件对象锚定主事件时，正文背景多城市、无关否定与行业背景不干扰', () => {
    const anchored = evaluateSiteValue(baseInput({
      title: '测试品牌杭州新店正式开业',
      content: '测试品牌杭州新店正式开业。测试品牌财报显示，上海、深圳、北京多个商业项目客流增长。公司否认了在上海、深圳关店的传闻，并称北京门店正常营业。',
      eventAction: '正式开店',
      eventObject: '杭州新店',
      summary: '测试品牌杭州新店正式开业。',
      keyPoints: '["杭州新店正式开业"]',
    }));
    expect(anchored.city).toEqual(['杭州']);
    expect(anchored.action).toMatchObject({ type: 'open', stage: 'fact', conflict: false });
    expect(anchored.riskFlags).not.toContain('city_conflict');
    expect(anchored.riskFlags).not.toContain('negated_action');
    expect(anchored.riskFlags).not.toContain('action_conflict');
    expect(anchored.recommend).toBe(true);

    const anchoredWithTitleDenial = evaluateSiteValue(baseInput({
      title: '测试品牌杭州新店正式开业，公司否认上海关店',
      content: '测试品牌杭州新店正式开业。公司在回应中否认了上海关店传闻。',
      eventAction: '正式开店',
      eventObject: '杭州新店',
      summary: '测试品牌杭州新店正式开业。',
      keyPoints: '["杭州新店正式开业"]',
    }));
    expect(anchoredWithTitleDenial.city).toEqual(['杭州']);
    expect(anchoredWithTitleDenial.riskFlags).not.toContain('city_conflict');
    expect(anchoredWithTitleDenial.riskFlags).not.toContain('negated_action');
    expect(anchoredWithTitleDenial.recommend).toBe(true);
    expect(anchoredWithTitleDenial.autoRecommend).toBe(false);
  });

  it('正文零散城市和行业开店词不跨句拼接为主事件', () => {
    const background = evaluateSiteValue(baseInput({
      title: '测试品牌发布年度财报',
      content: '测试品牌在上海总部召开业绩会。行业数据显示，深圳、北京多个商业项目新开门店数量增长。',
      eventAction: '发布财报',
      eventObject: '年度财报',
      summary: '测试品牌发布年度财报。',
      keyPoints: '[]',
    }));
    expect(background.action.type).toBe('unknown');
    expect(background.city).toEqual([]);
    expect(background.riskFlags).toContain('missing_city');
    expect(background.riskFlags).toContain('missing_action');
    expect(background.recommend).toBe(false);

    const productHr = evaluateSiteValue(baseInput({
      title: '测试品牌发布新品并宣布高管任命',
      content: '测试品牌在上海、深圳举办新品发布会。行业新开门店数量增长。',
      eventAction: '',
      eventObject: '新品发布',
      summary: '测试品牌发布新品并宣布高管任命。',
      keyPoints: '[]',
    }));
    expect(productHr.action.type).toBe('unknown');
    expect(productHr.city).toEqual([]);
    expect(productHr.recommend).toBe(false);
  });

  it('正文主事件需品牌/对象与动作局部同句；背景城市不混入', () => {
    const localEvent = evaluateSiteValue(baseInput({
      title: '行业周报：连锁品牌近期动态',
      content: '上海多家商场客流增长。测试品牌在杭州万象城正式开业。深圳一品牌发布新品。',
      eventAction: '',
      eventObject: '新店',
      summary: '行业周报。',
      keyPoints: '[]',
    }));
    expect(localEvent.city).toEqual(['杭州']);
    expect(localEvent.commercialProjects).toContain('万象城');
    expect(localEvent.action).toMatchObject({ type: 'open', stage: 'fact', conflict: false });
    expect(localEvent.riskFlags).not.toContain('city_conflict');
    expect(localEvent.recommend).toBe(true);
    expect(localEvent.autoRecommend).toBe(false);
  });

  it('签约/拿地计划与正式开业分开，计划阶段不误判事实', () => {
    const planned = evaluateSiteValue(baseInput({
      title: '测试品牌签约杭州万象城首店 预计2027年开业',
      content: '测试品牌与杭州万象城签约首店，预计2027年正式开业。',
      eventAction: '正式开店',
      eventObject: '杭州万象城首店',
    }));
    expect(planned.action).toMatchObject({ type: 'open', stage: 'planned', fact: false, conflict: false });
    expect(planned.recommend).toBe(true);
    expect(planned.autoRecommend).toBe(true);

    const committed = evaluateSiteValue(baseInput({
      title: '测试品牌杭州万象城首店签约落地',
      content: '测试品牌与杭州万象城签约首店。',
      eventAction: '',
      eventObject: '杭州万象城首店',
      summary: '测试品牌签约杭州万象城首店。',
      keyPoints: '[]',
    }));
    expect(committed.action).toMatchObject({ type: 'open', stage: 'planned', fact: false, conflict: false });
    expect(committed.recommend).toBe(true);

    const fact = evaluateSiteValue(baseInput({
      title: '测试品牌杭州万象城店正式开业',
      content: '测试品牌在杭州万象城正式开业。',
      eventAction: '计划开店',
      eventObject: '杭州万象城店',
    }));
    expect(fact.action).toMatchObject({ type: 'open', stage: 'fact', fact: true, conflict: false });
    expect(fact.recommend).toBe(true);
  });

  it('严格自动规则要求原标题直接支持线下动作与地点/项目，不接受仅 eventObject、正文或品牌城市', () => {
    const titleDirect = evaluateSiteValue(baseInput({
      title: '测试品牌杭州万象城新店正式开业',
      content: '测试品牌在杭州万象城正式开业。',
      eventAction: '正式开店',
      eventObject: '杭州万象城新店',
    }));
    expect(titleDirect.recommend).toBe(true);
    expect(titleDirect.autoRecommend).toBe(true);

    const objectOnlyLocation = evaluateSiteValue(baseInput({
      title: '测试品牌正式开业',
      content: '测试品牌正式开业。',
      eventObject: '上海万象城新店',
    }));
    expect(objectOnlyLocation.recommend).toBe(true);
    expect(objectOnlyLocation.autoRecommend).toBe(false);

    const contentOnlyLocation = evaluateSiteValue(baseInput({
      title: '测试品牌正式开业',
      content: '测试品牌在杭州万象城正式开业。',
      eventObject: '新店',
      summary: '测试品牌在杭州开设新店。',
      keyPoints: '["杭州新店开业"]',
    }));
    expect(contentOnlyLocation.recommend).toBe(true);
    expect(contentOnlyLocation.autoRecommend).toBe(false);

    const brandCityOnly = evaluateSiteValue(baseInput({
      title: '上海测试品牌正式开业',
      content: '上海测试品牌在杭州万象城正式开业。',
      brand: '["上海测试品牌"]',
      eventSubjects: '["上海测试品牌"]',
      eventObject: '新店',
      summary: '上海测试品牌在杭州万象城正式开业。',
      keyPoints: '["杭州新店开业"]',
    }));
    expect(brandCityOnly.recommend).toBe(true);
    expect(brandCityOnly.city).toEqual(['杭州']);
    expect(brandCityOnly.autoRecommend).toBe(false);
  });

  it('严格自动规则排除疑似关店/暂停营业与计划事实矛盾，但保留宽松人工推荐', () => {
    const suspendBody = evaluateSiteValue(baseInput({
      title: '测试品牌杭州万象城新店正式开业',
      content: '测试品牌杭州万象城新店正式开业。测试品牌北京门店暂停营业。',
      eventObject: '杭州万象城新店',
      summary: '测试品牌杭州万象城新店正式开业。',
      keyPoints: '["杭州新店正式开业"]',
    }));
    expect(suspendBody.recommend).toBe(true);
    expect(suspendBody.autoRecommend).toBe(false);

    const titleClose = evaluateSiteValue(baseInput({
      title: '测试品牌杭州万象城新店正式开业，杭州老店暂停营业',
      content: '测试品牌杭州万象城新店正式开业。',
      eventObject: '杭州万象城新店',
    }));
    expect(titleClose.recommend).toBe(true);
    expect(titleClose.autoRecommend).toBe(false);

    const planFact = evaluateSiteValue(baseInput({
      title: '测试品牌计划明年在杭州万象城开业',
      content: '测试品牌已于本月在杭州万象城正式开业。',
      eventObject: '杭州万象城新店',
    }));
    expect(planFact.recommend).toBe(true);
    expect(planFact.action.stage).toBe('planned');
    expect(planFact.autoRecommend).toBe(false);
  });

  it('事件证据字段按真实来源标注：eventObject 归于 ai，标题归于 title，正文归于 content', () => {
    const provenance = evaluateSiteValue(baseInput({
      title: '测试品牌杭州新店正式开业',
      eventObject: '上海万象城新店',
      content: '测试品牌在杭州新店正式开业。',
    }));
    expect(provenance.evidence).toContainEqual({ field: 'city', source: 'title', term: '杭州' });
    expect(provenance.evidence).toContainEqual({ field: 'city', source: 'ai', term: '上海' });
    expect(provenance.evidence).toContainEqual({ field: 'project', source: 'ai', term: '万象城' });

    const objectOnly = evaluateSiteValue(baseInput({
      title: '测试品牌动态',
      content: '测试品牌发布消息。',
      eventObject: '上海万象城新店正式开业',
      summary: '测试品牌动态。',
      keyPoints: '[]',
    }));
    expect(objectOnly.evidence).toContainEqual({ field: 'city', source: 'ai', term: '上海' });
    expect(objectOnly.evidence).toContainEqual({ field: 'project', source: 'ai', term: '万象城' });
    expect(objectOnly.evidence.some((item) => item.field === 'action' && item.source === 'title')).toBe(false);
    expect(objectOnly.evidence.some((item) => item.field === 'action' && item.source === 'ai')).toBe(true);
    expect(objectOnly.autoRecommend).toBe(false);
  });

  it('空品牌但事件主体存在时以主体保守兜底，没有动作则不推荐', () => {
    const fallback = evaluateSiteValue(baseInput({ brand: '[]', eventSubjects: '["测试主体"]' }));
    expect(fallback.brand).toEqual(['测试主体']);
    const noAction = evaluateSiteValue(baseInput({
      title: '测试品牌发布新品',
      content: '测试品牌在上海发布新品。',
      eventAction: '发布产品',
      eventObject: '新品',
      summary: '测试品牌发布新品。',
      keyPoints: '["发布新品"]',
    }));
    expect(noAction.action.type).toBe('unknown');
    expect(noAction.entityType).toBe('unknown');
    expect(noAction.riskFlags).toContain('missing_action');
    expect(noAction.recommend).toBe(false);
  });

  it('AI 动作被文本或自身否定时不得推荐', () => {
    const aiNegated = evaluateSiteValue(baseInput({
      title: '测试品牌上海业务动态',
      content: '测试品牌在上海有门店调整。',
      eventAction: '取消开店',
      eventObject: '上海门店',
      summary: '测试品牌上海动态。',
      keyPoints: '[]',
    }));
    expect(aiNegated.riskFlags).toContain('negated_action');
    expect(aiNegated.recommend).toBe(false);

    const textNegated = evaluateSiteValue(baseInput({
      title: '测试品牌取消杭州开店计划',
      content: '测试品牌取消杭州开店计划。',
      eventAction: '正式开店',
      eventObject: '杭州新店',
      summary: '取消开店计划。',
      keyPoints: '[]',
    }));
    expect(textNegated.riskFlags).toContain('negated_action');
    expect(textNegated.recommend).toBe(false);
  });
});

describe('回测特征时点', () => {
  it('有 AI 快照时优先使用原始快照，不被后续人工覆盖污染；缺失时才回退当前字段', () => {
    const snapshot = buildSiteValueInputFromSnapshot({
      title: '测试品牌正式开业',
      cleanContent: '测试品牌在上海开业。',
      brand: '["人工后改品牌"]',
      eventSubjects: '["人工后改主体"]',
      eventAction: '关闭门店',
      eventObject: '人工后改事项',
      aiConfidence: 90,
      aiSnapshot: JSON.stringify({
        brand: '["原始品牌"]',
        eventSubjects: '["原始品牌"]',
        eventAction: '正式开店',
        eventObject: '上海新店',
        aiConfidence: 90,
        isAd: false,
        adProbability: 5,
      }),
    });
    expect(snapshot.snapshotFallback).toBe(false);
    expect(snapshot.input.brand).toBe('["原始品牌"]');
    expect(snapshot.input.eventAction).toBe('正式开店');
    const missing = buildSiteValueInputFromSnapshot({
      title: '无快照',
      brand: '["当前品牌"]',
      eventAction: '正式开店',
      aiSnapshot: '{}',
    });
    expect(missing.snapshotFallback).toBe(true);
    expect(missing.input.brand).toBe('["当前品牌"]');
  });
});

describe('选址历史回测核心', () => {
  it('按 Event 去重，补充策略按旧门槛与选址并集去重，并统计人工补回与新增投递', () => {
    const rows: SiteValueBacktestRow[] = [
      row('e-base', { score: 82, relevance: 80, manualPush: true }),
      row('e-general-manual', {
        score: 72,
        relevance: 78,
        manualPush: true,
        input: baseInput({
          title: '测试品牌计划在杭州开店',
          content: '测试品牌计划在杭州新增10家门店。',
          eventAction: '计划开店',
          eventObject: '杭州新店',
          summary: '计划开店。',
          keyPoints: '["计划新增10家门店"]',
        }),
      }),
      row('e-same-band-no-city', {
        score: 71,
        relevance: 80,
        input: baseInput({
          title: '测试品牌正式开业',
          content: '测试品牌正式开业。',
          eventObject: '新店',
          summary: '测试品牌开业。',
          keyPoints: '["新店开业"]',
        }),
      }),
      row('e-low', { score: 60, relevance: 80, input: baseInput({ brand: '[]', eventSubjects: '[]' }) }),
      row('e-site-new', { score: 65, relevance: 80 }),
      row('e-base-only', {
        score: 85,
        relevance: 80,
        input: baseInput({ brand: '[]', eventSubjects: '[]' }),
      }),
      row('e-manual-outside', {
        score: 72,
        relevance: 75,
        manualPush: true,
        inPublicUniverse: false,
        publicDateKey: '2026-12-20',
      }),
      row('e-base', { score: 82, relevance: 80, manualPush: true }),
    ];
    const result = runSiteValueBacktest(rows, {
      windowDays: 30,
      windowStart: '2026-11-30',
      windowEnd: '2026-12-29',
      targetCount: 2,
      baseMinScore: 75,
      baseMinRelevance: 70,
    });
    expect(result.publicEvents).toBe(6);
    expect(result.manualForceEvents).toBe(3);
    expect(result.manualForceInPublicEvents).toBe(2);
    expect(result.baseCandidates).toBe(2);
    expect(result.simpleDropCandidates).toBe(4);
    expect(result.siteCandidates).toBe(3);
    expect(result.unionCandidates).toBe(4);
    expect(result.siteIncrementOverBase).toBe(2);
    expect(result.siteIncrementOverSimple).toBe(1);
    expect(result.strictCandidates).toBe(1);
    expect(result.strictIncrementOverBase).toBe(1);
    expect(result.strictUnionCandidates).toBe(3);
    expect(result.strictBaseOverlap).toBe(0);
    expect(result.strictManualOverlap).toBe(1);
    expect(result.strictManualRecoveredBySite).toBe(1);
    expect(result.strictManualMissedByUnion).toBe(0);
    expect(result.unionIncrementOverSimple).toBe(1);
    expect(result.baseManualOverlap).toBe(1);
    expect(result.simpleManualOverlap).toBe(2);
    expect(result.siteManualOverlap).toBe(2);
    expect(result.manualRecoveredBySite).toBe(1);
    expect(result.manualMissedByUnion).toBe(0);
    expect(result.sameBandPublicEvents).toBe(2);
    expect(result.sameBandSiteRecommended).toBe(1);
    expect(result.manualReviewCandidates).toBeGreaterThan(0);
    expect(result.deliveryDeltaOverBase).toBe(result.siteIncrementOverBase * 2);
    expect(result.baseDeliveriesEstimate).toBe(result.baseCandidates * 2);
    expect(result.unionDeliveriesEstimate).toBe(result.unionCandidates * 2);
    expect(result.primaryExclusionReasons).toMatchObject({ missing_brand: 2, missing_city: 1 });
    expect(result.manualMissReasons).toEqual({});
    expect(result.cases.some((item) => item.eventId === 'e-general-manual' && item.tags.includes('manual_recovered_by_site'))).toBe(true);
    expect(result.cases.some((item) => item.assessment.manualReview || item.assessment.observationReasons.length > 0)).toBe(true);
    expect(new Set(result.cases.map((item) => item.eventId)).size).toBe(result.cases.length);
    expect(result.notes.length).toBeGreaterThan(0);
  });
});
