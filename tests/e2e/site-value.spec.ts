import { expect, test, type Page } from '@playwright/test';

const ADMIN_TOKEN = process.env.API_TOKEN ?? 'ci-only-token';

async function login(page: Page): Promise<void> {
  await page.goto('/admin/login');
  await page.getByPlaceholder('API Token').fill(ADMIN_TOKEN);
  await page.getByRole('button', { name: '进入后台' }).click();
  await expect(page).toHaveURL(/\/admin(?:\?|$)/);
}

const assessment = {
  version: 'site-value-v4',
  score: 88,
  recommend: true,
  autoRecommend: true,
  manualReview: false,
  observationReasons: [],
  entityType: 'hybrid',
  brand: ['测试品牌'],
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
  rationale: ['品牌：测试品牌', '城市：杭州', '评分：15+20+15+30+8-0=88'],
};
const observationAssessment = {
  ...assessment,
  score: 38,
  recommend: false,
  autoRecommend: false,
  manualReview: true,
  observationReasons: ['venue_leasing_without_brand'],
  brand: [],
  riskFlags: ['missing_brand'],
  rationale: ['品牌：未知', '城市：杭州', '人工观察：商业项目招商/开业（无品牌）'],
};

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
  strictManualMissedByUnion: 23,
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
    title: '测试品牌杭州新店开业',
    sourceName: '测试来源',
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
    assessment,
  }],
  notes: ['按 Event 去重，每个 Event 仅用代表文章评估一次。'],
};

const candidateResult = {
  windowDays: 30,
  windowStart: '2026-12-01',
  windowEnd: '2026-12-30',
  scanLimit: 500,
  displayLimit: 50,
  scannedEvents: 500,
  scanTruncated: true,
  eligibleCandidates: 3,
  displayTruncated: false,
  items: [{
    eventId: 'e-1',
    articleId: 'a-1',
    title: '测试品牌杭州新店开业',
    sourceName: '测试来源',
    publicDateKey: '2026-12-29',
    score: 72,
    relevance: 80,
    siteScore: 88,
    siteRecommend: true,
    autoRecommend: true,
    autoEligible: true,
    computedOnly: false,
    manualReview: false,
    legacyPushEligible: false,
    assessment,
  }, {
    eventId: 'e-2',
    articleId: 'a-2',
    title: '杭州万象城正式开业招商',
    sourceName: '测试来源',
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
    title: '历史无存储实时规则推荐',
    sourceName: '测试来源',
    publicDateKey: '2026-12-28',
    score: 72,
    relevance: 80,
    siteScore: 88,
    siteRecommend: true,
    autoRecommend: true,
    autoEligible: false,
    computedOnly: true,
    manualReview: false,
    legacyPushEligible: false,
    assessment,
  }],
};

test('选址价值后台可查看回测/候选、显式确认启用并保存开关', async ({ page }) => {
  const writes: Record<string, string>[] = [];
  await page.route('**/api/site-value/backtest*', (route) => route.fulfill({ json: backtest }));
  await page.route('**/api/site-value/candidates*', (route) => route.fulfill({ json: candidateResult }));
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() === 'PUT') {
      writes.push(route.request().postDataJSON() as Record<string, string>);
      await route.fulfill({ json: { success: true } });
    } else {
      await route.continue();
    }
  });
  await login(page);
  await page.getByLabel('后台主导航').getByRole('button', { name: '设置' }).click();
  await page.getByRole('tab', { name: '选址价值' }).click();

  await expect(page.getByText('历史回测与案例对照')).toBeVisible();
  await expect(page.getByText('人工重合（公开样本） 旧/简单/宽松/严格')).toBeVisible();
  await expect(page.getByText('1/5/3/2', { exact: true })).toBeVisible();
  await expect(page.getByText('严格自动规则候选')).toBeVisible();
  await expect(page.getByText('严格自动规则：符合').first()).toBeVisible();
  await expect(page.getByText('公开事件排除原因（按主因去重）', { exact: false })).toBeVisible();
  await expect(page.getByText('公开人工强推未被并集覆盖原因', { exact: false })).toBeVisible();
  await expect(page.getByText('人工观察线索（不计入自动推荐）')).toBeVisible();
  await expect(page.getByText('仅覆盖最新 500 条', { exact: false })).toBeVisible();
  await expect(page.getByText('仅本次计算')).toBeVisible();
  await expect(page.getByText('实际自动资格：是')).toBeVisible();
  await expect(page.getByText('实际自动资格：否').first()).toBeVisible();
  await expect(page.getByText('测试品牌杭州新店开业').first()).toBeVisible();
  await expect(page.getByText('杭州万象城正式开业招商')).toBeVisible();
  await expect(page.getByText('历史无存储实时规则推荐')).toBeVisible();
  const detailLink = page.getByRole('link', { name: /打开详情审核/ }).first();
  await expect(detailLink).toHaveAttribute('href', '/admin?articleId=a-1&panel=cluster');

  page.on('dialog', (dialog) => { void dialog.accept(); });
  await page.getByRole('switch', { name: '启用选址价值自动选取' }).click();
  await expect(page.getByText('保存后生效', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect.poll(() => writes.some((body) => body.site_value_auto_push_enabled === 'true')).toBe(true);
});

test('选址价值接口异常时显示可重试错误，恢复后重新加载', async ({ page }) => {
  let fail = true;
  await page.route('**/api/site-value/backtest*', (route) => fail
    ? route.fulfill({ status: 500, json: { error: '回测暂时不可用' } })
    : route.fulfill({ json: backtest }));
  await page.route('**/api/site-value/candidates*', (route) => fail
    ? route.fulfill({ status: 500, json: { error: '候选暂时不可用' } })
    : route.fulfill({ json: candidateResult }));
  await login(page);
  await page.getByLabel('后台主导航').getByRole('button', { name: '设置' }).click();
  await page.getByRole('tab', { name: '选址价值' }).click();
  await expect(page.getByText('回测暂时不可用')).toBeVisible();
  await expect(page.getByText('候选暂时不可用')).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.getByText('人工重合（公开样本） 旧/简单/宽松/严格')).toBeVisible();
  await expect(page.getByText('测试品牌杭州新店开业').first()).toBeVisible();
});
