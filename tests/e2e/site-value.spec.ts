import { expect, test, type Page } from '@playwright/test';

const ADMIN_TOKEN = process.env.API_TOKEN ?? 'ci-only-token';

async function login(page: Page): Promise<void> {
  await page.goto('/admin/login');
  await page.getByPlaceholder('API Token').fill(ADMIN_TOKEN);
  await page.getByRole('button', { name: '进入后台' }).click();
  await expect(page).toHaveURL(/\/admin(?:\?|$)/);
}

const baseAssessment = {
  version: 'site-value-v4',
  score: 88,
  recommend: true,
  autoRecommend: true,
  manualReview: false,
  observationReasons: [],
  entityType: 'hybrid',
  brand: ['星澜茶饮'],
  city: ['杭州'],
  commercialProjects: ['万象城'],
  venueType: true,
  action: { type: 'open', stage: 'fact', fact: true, conflict: false, terms: ['开业'] },
  onlineChannels: ['mini_program'],
  riskFlags: [],
  components: { brand: 15, city: 20, project: 15, action: 30, evidence: 8 },
  evidence: [
    { field: 'city', source: 'title', term: '杭州' },
    { field: 'action', source: 'title', term: '开业' },
  ],
  rationale: ['品牌：星澜茶饮', '城市：杭州', '评分：15+20+15+30+8-0=88'],
};

const historyAssessment = {
  ...baseAssessment,
  score: 76,
  brand: ['青禾书店'],
  city: ['宁波'],
  commercialProjects: ['和义大道'],
  entityType: 'offline',
  onlineChannels: [],
  action: { type: 'open', stage: 'planned', fact: false, conflict: false, terms: ['计划开业'] },
  components: { brand: 15, city: 20, project: 15, action: 25, evidence: 5 },
  rationale: ['品牌：青禾书店', '城市：宁波', '动作：开店/开业 · 计划/拟推进', '评分：15+20+15+25+5-4=76'],
};

const observationAssessment = {
  ...baseAssessment,
  score: 38,
  recommend: false,
  autoRecommend: false,
  manualReview: true,
  observationReasons: ['venue_leasing_without_brand'],
  brand: [],
  riskFlags: ['missing_brand'],
  entityType: 'offline',
  onlineChannels: [],
  action: { type: 'open', stage: 'planned', fact: false, conflict: false, terms: ['招商'] },
  rationale: ['品牌：未知', '城市：杭州', '人工观察：商业项目招商/开业（无品牌）'],
};

function buildCandidateResult(autoPushEnabled: boolean, truncatedDisplay = false) {
  return {
    windowDays: 30,
    windowStart: '2026-12-01',
    windowEnd: '2026-12-30',
    scanLimit: 500,
    displayLimit: truncatedDisplay ? 3 : 50,
    scannedEvents: 500,
    scanTruncated: true,
    eligibleCandidates: truncatedDisplay ? 6 : 3,
    displayTruncated: truncatedDisplay,
    items: [{
      eventId: 'e-1',
      articleId: 'a-1',
      title: '星澜茶饮杭州新店开业',
      sourceName: '示例来源',
      publicDateKey: '2026-12-29',
      score: 72,
      relevance: 80,
      siteScore: 88,
      siteRecommend: true,
      autoRecommend: true,
      autoEligible: autoPushEnabled,
      computedOnly: false,
      manualReview: false,
      legacyPushEligible: false,
      assessment: baseAssessment,
    }, {
      eventId: 'e-2',
      articleId: 'a-2',
      title: '杭州万象城启动餐饮招商，首批品牌名单公布',
      sourceName: '示例来源',
      publicDateKey: '2026-12-29',
      score: 72,
      relevance: 80,
      siteScore: 38,
      siteRecommend: false,
      autoRecommend: false,
      autoEligible: false,
      computedOnly: false,
      manualReview: true,
      legacyPushEligible: false,
      assessment: observationAssessment,
    }, {
      eventId: 'e-3',
      articleId: 'a-3',
      title: '青禾书店宁波店计划开业',
      sourceName: '示例城市号',
      publicDateKey: '2026-12-28',
      score: 78,
      relevance: 80,
      siteScore: 76,
      siteRecommend: true,
      autoRecommend: true,
      autoEligible: false,
      computedOnly: true,
      manualReview: false,
      legacyPushEligible: true,
      assessment: historyAssessment,
    }],
  };
}

const backtest = {
  windowDays: 30,
  windowStart: '2026-11-30',
  windowEnd: '2026-12-29',
  targetCount: 2,
  baseMinScore: 80,
  baseMinRelevance: 71,
  simpleDropMinScore: 75,
  simpleDropMinRelevance: 71,
  publicEvents: 474,
  manualForceEvents: 27,
  manualForceInPublicEvents: 25,
  baseCandidates: 83,
  simpleDropCandidates: 132,
  siteCandidates: 31,
  unionCandidates: 113,
  siteIncrementOverBase: 30,
  siteIncrementOverSimple: 29,
  unionIncrementOverSimple: 29,
  strictCandidates: 24,
  strictUnionCandidates: 105,
  strictIncrementOverBase: 22,
  strictBaseOverlap: 2,
  strictBaseOnly: 81,
  strictSiteOnly: 22,
  strictManualOverlap: 2,
  strictManualRecoveredBySite: 2,
  strictManualMissedByUnion: 22,
  baseManualOverlap: 1,
  simpleManualOverlap: 5,
  siteManualOverlap: 3,
  manualRecoveredBySite: 3,
  manualMissedByBase: 24,
  manualMissedBySimple: 20,
  manualMissedBySite: 22,
  manualMissedByUnion: 21,
  sameBandPublicEvents: 49,
  sameBandSiteRecommended: 1,
  overlapBaseAndSite: 1,
  baseOnly: 82,
  siteOnly: 30,
  manualReviewCandidates: 225,
  deliveryDeltaOverBase: 60,
  baseDeliveriesEstimate: 166,
  unionDeliveriesEstimate: 226,
  snapshotFallbackRows: 0,
  primaryExclusionReasons: { city_conflict: 133, negated_action: 89, action_conflict: 73 },
  manualMissReasons: { city_conflict: 8, negated_action: 6, relevance_below_threshold: 4, missing_city: 1, no_store_action: 1, action_conflict: 1 },
  cases: [{
    eventId: 'e-1',
    articleId: 'a-1',
    title: '星澜茶饮杭州新店开业',
    sourceName: '示例来源',
    publicDateKey: '2026-12-29',
    inPublicUniverse: true,
    manualPush: true,
    genericScore: 72,
    relevance: 80,
    siteScore: 88,
    siteRecommend: true,
    autoRecommend: true,
    manualReview: false,
    baseEligible: false,
    simpleDropEligible: true,
    riskFlags: [],
    tags: ['manual_force', 'site', 'base_miss', 'site_increment_over_base', 'manual_recovered_by_site'],
    assessment: baseAssessment,
  }],
  notes: [
    '按 Event 去重，每个 Event 仅用代表文章评估一次。',
    '基准=当前通用门槛（80/71）；简单降分参考=75/71；补充策略=旧门槛与选址推荐取并集去重。',
  ],
};

test('选址价值后台可查看模拟/候选、显式确认启用并保存开关', async ({ page }) => {
  const writes: Record<string, string>[] = []
  const dialogMessages: string[] = []
  let acceptConfirm = false
  let autoPushEnabled = false
  let failCandidates = false
  let candidateRequests = 0
  page.on('dialog', async (dialog) => {
    dialogMessages.push(dialog.message())
    if (acceptConfirm) await dialog.accept()
    else await dialog.dismiss()
  })
  await page.route('**/api/site-value/backtest*', (route) => route.fulfill({ json: backtest }))
  await page.route('**/api/site-value/candidates*', (route) => {
    candidateRequests += 1
    if (failCandidates) return route.fulfill({ status: 500, json: { error: '候选暂时不可用' } })
    return route.fulfill({ json: buildCandidateResult(autoPushEnabled) })
  })
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as Record<string, string>
      writes.push(body)
      autoPushEnabled = body.site_value_auto_push_enabled === 'true'
      await route.fulfill({ json: { success: true } })
    } else {
      await route.continue()
    }
  })
  await login(page)
  await page.getByLabel('后台主导航').getByRole('button', { name: '设置' }).click()
  await page.getByRole('tab', { name: '选址价值' }).click()

  await expect(page.getByText('已关闭', { exact: true })).toBeVisible()
  await expect(page.getByText('仅补推开启后新建并公开的资讯')).toBeVisible()
  await expect(page.getByText('推送模拟 · 截至昨日')).toBeVisible()
  await expect(page.getByText(/原规则\s*83\s*\+\s*补推\s*22\s*=\s*合计\s*105/)).toBeVisible()
  await expect(page.getByText('自动补推多选')).toHaveCount(0)
  await expect(page.getByText('模拟结果，非实际发送')).toHaveCount(0)
  await expect(page.getByText('12-01～12-30（含今天）')).toBeVisible()
  await expect(page.getByText('仅检查最近 500 条')).toBeVisible()
  await expect(page.getByText('已扫描', { exact: false })).toHaveCount(0)
  await expect(page.getByText('星澜茶饮杭州新店开业').first()).toBeVisible()
  await expect(page.getByText('青禾书店宁波店计划开业')).toBeVisible()
  await expect(page.getByText('待人工审核').first()).toBeVisible()
  await expect(page.getByText('已达原门槛')).toBeVisible()
  await expect(page.getByText('可自动补推')).toHaveCount(0)
  await expect(page.getByText('筛查结果', { exact: false })).toHaveCount(0)

  const detailLink = page.getByRole('link', { name: '审核：星澜茶饮杭州新店开业' })
  await expect(detailLink).toHaveAttribute('href', '/admin?articleId=a-1&panel=cluster')

  const firstTitle = page.getByRole('button', { name: '星澜茶饮杭州新店开业' }).first()
  await expect(firstTitle).toHaveAttribute('aria-expanded', 'false')
  await firstTitle.click()
  await expect(firstTitle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText(/筛查结果\s*人工推荐；自动补推规则：符合/)).toBeVisible()
  await expect(page.getByText(/实际自动资格\s*不可自动补推 · 原推送门槛：未达/)).toBeVisible()
  await expect(page.getByText(/评估方式\s*已有评估记录/)).toBeVisible()
  await expect(page.getByText(/发布日期\s*2026-12-29/)).toBeVisible()
  await expect(page.getByText(/分项评分\s*品牌 15/)).toBeVisible()
  await expect(page.getByText(/命中证据\s*城市：杭州、动作：开业/)).toBeVisible()
  await expect(page.getByText('city:杭州', { exact: false })).toHaveCount(0)
  await expect(page.getByText('依据', { exact: true })).toBeVisible()
  await firstTitle.click()
  await expect(firstTitle).toHaveAttribute('aria-expanded', 'false')
  await firstTitle.focus()
  await page.keyboard.press('Enter')
  await expect(firstTitle).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Enter')
  await expect(firstTitle).toHaveAttribute('aria-expanded', 'false')

  await page.getByRole('button', { name: '观察 1' }).click()
  await expect(page.getByText('杭州万象城启动餐饮招商，首批品牌名单公布')).toBeVisible()
  await expect(page.getByText('风险：品牌缺失')).toBeVisible()
  const observeTitle = page.getByRole('button', { name: '杭州万象城启动餐饮招商，首批品牌名单公布' })
  if (await observeTitle.getAttribute('aria-expanded') === 'false') await observeTitle.click()
  await expect(page.getByText(/观察原因\s*商业项目招商\/开业（无品牌）/)).toBeVisible()
  await expect(page.getByText(/风险\/缺失\s*品牌缺失/)).toBeVisible()
  await page.getByRole('button', { name: '推荐 2' }).click()
  await expect(page.getByText('星澜茶饮杭州新店开业').first()).toBeVisible()

  await page.getByRole('button', { name: '查看明细' }).click()
  const matrix = page.getByRole('table', { name: '推送策略对比' })
  await expect(matrix).toBeVisible()
  await expect(matrix.getByRole('columnheader', { name: '覆盖人工推送' })).toBeVisible()
  await expect(matrix.getByRole('row', { name: /原规则/ })).toContainText('83')
  const simpleRow = matrix.getByRole('row', { name: /降低5分/ })
  await expect(simpleRow).toContainText('132')
  await expect(simpleRow).toContainText('+49')
  await expect(simpleRow).toContainText('5/25')
  const strictRow = matrix.getByRole('row', { name: /自动补推/ })
  await expect(strictRow).toContainText('24')
  await expect(strictRow).toContainText('+22')
  await expect(strictRow).toContainText('105')
  await expect(strictRow).toContainText('2/25')
  const siteRow = matrix.getByRole('row', { name: /人工推荐/ })
  await expect(siteRow).toContainText('31')
  await expect(siteRow).toContainText('+30')
  await expect(siteRow).toContainText('113')
  await expect(siteRow).toContainText('3/25')

  await expect(page.getByText('统计区间：2026-11-30～2026-12-29（近 30 天，截至昨日）')).toBeVisible()
  await expect(page.getByText('公开资讯：474 条')).toBeVisible()
  await expect(page.getByText('当前启用的推送目标：2 个')).toBeVisible()
  await expect(page.getByText('自动补推与原规则重合 2 条；仅原规则 81 条；仅自动补推 22 条')).toBeVisible()
  await expect(page.getByText('人工推送遗漏：原规则 24 条 / 降低5分 20 条 / 人工推荐 22 条 / 原规则与人工推荐合计 21 条')).toBeVisible()
  await expect(page.getByText('补回人工推送：人工推荐 3 条 / 自动补推 2 条；自动补推合计仍遗漏 22 条')).toBeVisible()
  await expect(page.getByText('预计投递：原规则 166 次 / 原规则与人工推荐合计 226 次；人工推荐新增 60 次（30 条 × 2 个目标）')).toBeVisible()
  await expect(page.getByText('未达原规则的主要原因')).toBeVisible()
  await expect(page.getByText('人工推送未被覆盖的原因')).toBeVisible()
  await expect(page.getByText('口径说明')).toBeVisible()
  await expect(page.getByText('基准=当前通用门槛', { exact: false })).toHaveCount(0)
  await expect(page.getByText('并集', { exact: false })).toHaveCount(0)
  await expect(page.getByText('参考案例（1）')).toBeVisible()
  await expect(page.getByText('· 较原规则新增')).toBeVisible()
  await expect(page.getByText('· 原规则命中', { exact: false })).toHaveCount(0)
  await page.getByRole('button', { name: '收起明细' }).click()
  await expect(page.getByText('参考案例（1）')).toHaveCount(0)

  const toggle = page.getByRole('switch', { name: '启用选址价值自动选取' })
  const requestsBeforeDraft = candidateRequests
  acceptConfirm = false
  await toggle.click()
  await expect(page.getByText('已关闭', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '保存设置' })).toHaveCount(0)
  await page.waitForTimeout(150)
  expect(candidateRequests).toBe(requestsBeforeDraft)

  acceptConfirm = true
  await toggle.click()
  await expect(page.getByText('待保存：开启（当前已关闭）')).toBeVisible()
  await expect(page.getByRole('button', { name: '保存设置' })).toBeVisible()
  await page.waitForTimeout(150)
  expect(candidateRequests).toBe(requestsBeforeDraft)
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect.poll(() => writes.some((body) => body.site_value_auto_push_enabled === 'true')).toBe(true)
  await expect(page.getByText('已开启', { exact: true })).toBeVisible()
  await expect(page.getByRole('switch', { name: '关闭选址价值自动选取' })).toBeVisible()
  await expect(page.getByText('可自动补推')).toHaveCount(1)
  expect(candidateRequests).toBeGreaterThan(requestsBeforeDraft)
  expect(dialogMessages.every((message) => !message.includes('安全门禁'))).toBe(true)
  expect(dialogMessages.some((message) => message.includes('仅对保存后新建并公开的资讯生效'))).toBe(true)

  failCandidates = true
  await page.getByRole('switch', { name: '关闭选址价值自动选取' }).click()
  await expect(page.getByText('待保存：关闭（当前已开启）')).toBeVisible()
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect.poll(() => writes.some((body) => body.site_value_auto_push_enabled === 'false')).toBe(true)
  await expect(page.getByText('已关闭', { exact: true })).toBeVisible()
  await expect(page.getByText('候选暂时不可用')).toBeVisible()
  await expect(page.getByText('可自动补推')).toHaveCount(0)
  failCandidates = false
  await page.getByRole('button', { name: '重试' }).click()
  await expect(page.getByText('待人工审核').first()).toBeVisible()
  await expect(page.getByText('可自动补推')).toHaveCount(0)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: '观察 1' }).click()
  await expect(page.getByText('杭州万象城启动餐饮招商，首批品牌名单公布')).toBeVisible()
  const observeTitleMobile = page.getByRole('button', { name: '杭州万象城启动餐饮招商，首批品牌名单公布' })
  if (await observeTitleMobile.getAttribute('aria-expanded') === 'false') await observeTitleMobile.click()
  await expect(page.getByText(/观察原因\s*商业项目招商\/开业（无品牌）/)).toBeVisible()
  await page.getByRole('button', { name: '查看明细' }).click()
  await expect(page.getByRole('table', { name: '推送策略对比' })).toBeVisible()
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(mobileOverflow).toBeLessThanOrEqual(0)
})

test('选址价值异常恢复、切换时间范围与空态', async ({ page }) => {
  const base = backtest
  let fail = true
  let empty = false
  let truncated = false
  await page.route('**/api/site-value/backtest*', async (route) => {
    if (fail) return route.fulfill({ status: 500, json: { error: '回测暂时不可用' } })
    const days = new URL(route.request().url()).searchParams.get('days')
    if (days === '7') {
      await new Promise((resolve) => setTimeout(resolve, 300))
      return route.fulfill({ json: { ...base, windowDays: 7, windowStart: '2026-12-24', windowEnd: '2026-12-30', baseCandidates: 17, strictCandidates: 4, strictIncrementOverBase: 2, strictUnionCandidates: 19 } })
    }
    return route.fulfill({ json: base })
  })
  await page.route('**/api/site-value/candidates*', async (route) => {
    if (fail) return route.fulfill({ status: 500, json: { error: '候选暂时不可用' } })
    if (empty) return route.fulfill({ json: { ...buildCandidateResult(false), eligibleCandidates: 0, items: [] } })
    if (truncated) return route.fulfill({ json: buildCandidateResult(false, true) })
    const days = new URL(route.request().url()).searchParams.get('days')
    if (days === '7') {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const result = buildCandidateResult(false)
      return route.fulfill({ json: { ...result, windowDays: 7, windowStart: '2026-12-24', windowEnd: '2026-12-30', items: [result.items[0]] } })
    }
    return route.fulfill({ json: buildCandidateResult(false) })
  })
  await login(page)
  await page.getByLabel('后台主导航').getByRole('button', { name: '设置' }).click()
  await page.getByRole('tab', { name: '选址价值' }).click()
  await expect(page.getByText('回测暂时不可用')).toBeVisible()
  await expect(page.getByText('候选暂时不可用')).toBeVisible()
  await expect(page.getByText('推送模拟 · 截至昨日')).toHaveCount(0)
  await expect(page.getByText('星澜茶饮杭州新店开业')).toHaveCount(0)

  fail = false
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByText('推送模拟 · 截至昨日')).toBeVisible()
  await expect(page.getByText(/原规则\s*83\s*\+\s*补推\s*22\s*=\s*合计\s*105/)).toBeVisible()
  await expect(page.getByText('星澜茶饮杭州新店开业').first()).toBeVisible()

  await page.getByRole('button', { name: '近 7 天' }).click()
  await expect(page.getByText('推送模拟加载中…')).toBeVisible()
  await expect(page.getByText('推送模拟 · 截至昨日')).toHaveCount(0)
  await expect(page.getByText('星澜茶饮杭州新店开业')).toHaveCount(0)
  await expect(page.getByText(/原规则\s*17\s*\+\s*补推\s*2\s*=\s*合计\s*19/)).toBeVisible()
  await expect(page.getByText('12-24～12-30（含今天）')).toBeVisible()

  await page.getByRole('button', { name: '近 30 天' }).click()
  await expect(page.getByText(/原规则\s*83\s*\+\s*补推\s*22\s*=\s*合计\s*105/)).toBeVisible()
  await page.getByRole('button', { name: '近 7 天' }).click()
  await page.getByRole('button', { name: '近 30 天' }).click()
  await expect(page.getByText(/原规则\s*83\s*\+\s*补推\s*22\s*=\s*合计\s*105/)).toBeVisible()
  await page.waitForTimeout(400)
  await expect(page.getByText('推送模拟 · 截至昨日')).toBeVisible()
  await expect(page.getByText(/原规则\s*17/)).toHaveCount(0)

  empty = true
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByText('这个窗口暂无待审核候选。')).toBeVisible()
  await expect(page.getByRole('button', { name: '推荐 0' })).toBeVisible()
  await expect(page.getByRole('button', { name: '观察 0' })).toBeVisible()

  empty = false
  truncated = true
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByText('仅检查最近 500 条，显示 3/6 条')).toBeVisible()
  await expect(page.getByText('星澜茶饮杭州新店开业').first()).toBeVisible()
})
