import { expect, test, type Page } from '@playwright/test';

const ADMIN_TOKEN = process.env.API_TOKEN ?? 'ci-only-token';

async function login(page: Page): Promise<void> {
  await page.goto('/admin/login');
  await page.getByPlaceholder('API Token').fill(ADMIN_TOKEN);
  await page.getByRole('button', { name: '进入后台' }).click();
  await expect(page).toHaveURL(/\/admin(?:\?|$)/);
}

function emptySnapshot() {
  return {
    activeJob: null,
    latestJob: null,
    runtime: { lastCrawlAt: null, lastCrawlCount: null, nextCrawlAt: null },
    sources: [],
    fetchedAt: Date.now(),
    hasMoreArticles: false,
    hasMoreDiscarded: false,
    technicalTotal: 0,
    autoRetryTotal: 0,
  };
}

async function mockWorkbenchBasics(page: Page, snapshot: () => unknown = emptySnapshot) {
  await page.route('**/api/crawl-log/status?limit=*', async (route) => {
    await route.fulfill({ json: snapshot() });
  });
  await page.route('**/api/admin/work-queue-summary', async (route) => {
    await route.fulfill({ json: {
      technical: { total: 0, sources: 0, processFailed: 0, clusterFailed: 0, aiFailed: 0, pushFailed: 0, autoRetry: 0 },
      human: { total: 1, clusterReview: 1, lowConfidence: 1 },
    } });
  });
}

function articleFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'a-low',
    eventId: 'e1',
    clusterStatus: 'needs_review',
    clusteredAt: null,
    event: { id: 'e1', articleCount: 2, representativeArticleId: 'a-low', pushedAt: null, viewCount: 0, originalClickCount: 0 },
    sourceId: 's1',
    url: 'https://example.com/a-low',
    title: '低置信与待复核文章',
    originalSource: null,
    excerpt: '摘要',
    relevance: 80,
    summary: '摘要内容',
    brand: '["测试品牌"]',
    category: '零售',
    score: 72,
    aiConfidence: 55,
    aiStatus: 'done',
    fetchStatus: 'fetched',
    skipReason: null,
    skipCode: '',
    lowConfidenceReviewStatus: 'pending',
    isAd: false,
    publicOverride: 'auto',
    publicStatus: 'unpublished',
    pushedAt: null,
    pushUrgency: 'normal',
    publishedAt: '2026-12-26T00:00:00.000Z',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    eventSubjects: '["测试品牌"]',
    eventAction: '开业',
    eventObject: '门店',
    eventKey: '测试品牌/开业/门店',
    eventKeyConfidence: 80,
    eventScore: 70,
    contentScore: 60,
    adProbability: 5,
    fetchError: null,
    aiError: null,
    clusterError: null,
    publicPublicationReason: 'not-event-representative',
    aiSnapshot: '{}',
    manualOverrides: '[]',
    manualCorrectedAt: null,
    viewCount: 0,
    originalClickCount: 0,
    cleanContent: '正文内容',
    keyPoints: '["要点一"]',
    rawScore: 65,
    source: { name: '测试源', type: 'html', url: 'https://example.com/feed' },
    pushLogs: [],
    ...overrides,
  };
}

function eventFixture(overrides: Record<string, unknown> = {}) {
  return {
    hasMoreArticles: false,
    id: 'e1',
    status: 'active',
    clusterReviewStatus: 'pending',
    representativeArticleId: 'a-low',
    representativeManual: false,
    articleCount: 2,
    pushedAt: null,
    publicStatus: 'unpublished',
    firstSeenAt: '2026-12-26T00:00:00.000Z',
    lastSeenAt: '2026-12-26T00:00:00.000Z',
    recommendedCandidateEventId: null,
    pushTargetStates: [],
    audits: [],
    brandCandidates: [],
    articles: [{
      id: 'a-low',
      title: '低置信与待复核文章',
      url: 'https://example.com/a-low',
      eventKey: '测试品牌/开业/门店',
      score: 72,
      relevance: 80,
      eventScore: 70,
      contentScore: 60,
      aiConfidence: 55,
      aiStatus: 'done',
      publicStatus: 'unpublished',
      publicOverride: 'auto',
      pushStatus: 'none',
      isAd: false,
      brand: '["测试品牌"]',
      category: '零售',
      clusterStatus: 'needs_review',
      publishedAt: '2026-12-26T00:00:00.000Z',
      createdAt: '2026-12-26T00:00:00.000Z',
      source: { name: '测试源', type: 'html', publicEnabled: true, deleted: false },
    }],
    ...overrides,
  };
}

test('工作台支持低置信处置与待复核文章显式确认归入目标事件', async ({ page }) => {
  await mockWorkbenchBasics(page);
  let lowConfidenceStatus = 'pending';
  const reviewBodies: Array<Record<string, unknown>> = [];

  await page.route('**/api/articles/a-low/review', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    reviewBodies.push(body);
    if (body.kind === 'low_confidence') lowConfidenceStatus = String(body.action) === 'confirm' ? 'confirmed' : 'ignored';
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/articles/a-low', async (route) => {
    await route.fulfill({ json: articleFixture({ lowConfidenceReviewStatus: lowConfidenceStatus }) });
  });
  await page.route('**/api/events/e1**', async (route) => {
    await route.fulfill({ json: eventFixture({ clusterReviewStatus: lowConfidenceStatus === 'confirmed' ? 'confirmed' : 'pending' }) });
  });
  await page.route('**/api/events/search?*', async (route) => {
    await route.fulfill({ json: [{
      id: 'e2',
      articleCount: 1,
      lastSeenAt: '2026-12-26T00:00:00.000Z',
      clusterReviewStatus: 'confirmed',
      publicStatus: 'published',
      pushedAt: null,
      representativeArticle: {
        title: '已确认目标事件',
        eventKey: '目标/发布/事项',
        score: 80,
        relevance: 80,
        publishedAt: null,
        source: { name: '其他源' },
      },
    }] });
  });

  await login(page);
  await page.goto('/admin?articleId=a-low');
  await expect(page.getByRole('heading', { name: '低置信与待复核文章' })).toBeVisible();

  await page.getByRole('button', { name: '确认此分析' }).click();
  await expect.poll(() => reviewBodies.some((body) => body.kind === 'low_confidence' && body.action === 'confirm')).toBe(true);
  await expect(page.getByText('低置信处置：已确认')).toBeVisible();

  const eventSearchInput = page.getByPlaceholder('标题、品牌或事件键');
  await eventSearchInput.fill('目标');
  await eventSearchInput.press('Enter');
  const confirmExistingButton = page.getByRole('button', { name: /归入：.*已确认目标事件/ });
  await expect(confirmExistingButton).toBeVisible();
  page.on('dialog', (dialog) => { void dialog.accept(); });
  await confirmExistingButton.click();
  await expect.poll(() => reviewBodies.some((body) => (
    body.kind === 'cluster_review' && body.action === 'confirm_existing' && body.targetEventId === 'e2'
  ))).toBe(true);
});

test('工作台可从 AI 快照恢复事件身份', async ({ page }) => {
  await mockWorkbenchBasics(page);
  const reviewBodies: Array<Record<string, unknown>> = [];
  let restored = false;
  const skipped = articleFixture({
    id: 'a-skip',
    eventId: null,
    event: null,
    clusterStatus: 'pending',
    aiStatus: 'skipped',
    aiConfidence: null,
    skipReason: 'AI 连续失败 5 次，已放弃',
    skipCode: 'technical_exhausted',
    aiSnapshot: JSON.stringify({
      eventSubjects: '["测试品牌"]',
      eventAction: '开业',
      eventObject: '新店',
      eventKeyConfidence: 88,
    }),
  });
  await page.route('**/api/articles/a-skip/review', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    reviewBodies.push(body);
    if (body.kind === 'identity') restored = true;
    await route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/articles/a-skip', async (route) => {
    await route.fulfill({ json: restored
      ? { ...skipped, aiStatus: 'done', eventSubjects: '["测试品牌"]', eventAction: '开业', eventObject: '新店', eventKey: '测试品牌/开业/新店' }
      : skipped });
  });

  await login(page);
  await page.goto('/admin?articleId=a-skip');
  const restoreButton = page.getByRole('button', { name: '从快照恢复身份' });
  await expect(restoreButton).toBeVisible();
  page.on('dialog', (dialog) => { void dialog.accept(); });
  await restoreButton.click();
  await expect.poll(() => reviewBodies.some((body) => body.kind === 'identity' && body.action === 'restore')).toBe(true);
});

test('工作台文章行按阶段忽略与恢复技术异常，不隐藏其他阶段', async ({ page }) => {
  let ignoredStages: string[] = [];
  let issues = ['process_failed', 'ai_failed'];
  const statusBodies: Array<Record<string, unknown>> = [];

  const snapshot = () => ({
    activeJob: null,
    latestJob: null,
    runtime: { lastCrawlAt: null, lastCrawlCount: null, nextCrawlAt: null },
    sources: [{
      id: 's1',
      name: '测试源',
      status: ignoredStages.length > 0 ? 'success' : 'error',
      articles: [{
        id: 'a-tech',
        title: '双阶段技术异常文章',
        createdAt: '2026-12-26T00:00:00.000Z',
        publishedAt: '2026-12-26T00:00:00.000Z',
        crawl: 'done',
        process: ignoredStages.includes('process') ? 'skipped' : 'failed',
        cluster: 'pending',
        ai: ignoredStages.includes('ai') ? 'skipped' : 'failed',
        score: null,
        anomalyLabels: [],
        push: 'not_applicable',
        pushResultUnknown: false,
        skipCode: '',
        lastTime: new Date('2026-12-26T00:00:00.000Z').getTime(),
        clusterStatus: 'pending',
        technicalIssues: issues,
        technicalState: 'manual',
        technicalIgnoredStages: ignoredStages,
        technicalErrorReasons: {
          ...(ignoredStages.includes('process') ? {} : { process: '详情抓取失败' }),
          ...(ignoredStages.includes('ai') ? {} : { ai: 'AI 分析失败' }),
        },
        eventArticleCount: null,
        isEventRepresentative: false,
        isPublic: false,
      }],
      discarded: [],
      deduped: 0,
      filtered: 0,
      itemsFound: 1,
      expanded: true,
      lastRunStatus: 'failed',
      lastRunNewArticles: 0,
      lastRunError: '',
    }],
    fetchedAt: Date.now(),
    hasMoreArticles: false,
    hasMoreDiscarded: false,
    technicalTotal: 1,
    autoRetryTotal: 0,
  });

  await mockWorkbenchBasics(page, snapshot);
  await page.route('**/api/articles/a-tech/technical-status', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    statusBodies.push(body);
    if (body.action === 'ignore') {
      ignoredStages = [...new Set([...ignoredStages, String(body.stage)])];
      issues = issues.filter((issue) => {
        if (body.stage === 'process') return issue !== 'process_failed';
        if (body.stage === 'ai') return issue !== 'ai_failed';
        return true;
      });
    } else {
      ignoredStages = ignoredStages.filter((stage) => stage !== body.stage);
      if (body.stage === 'process' && !issues.includes('process_failed')) issues = [...issues, 'process_failed'];
      if (body.stage === 'ai' && !issues.includes('ai_failed')) issues = [...issues, 'ai_failed'];
    }
    await route.fulfill({ json: { ok: true } });
  });

  await login(page);
  await expect(page.getByRole('button', { name: '忽略处理', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '忽略处理', exact: true }).click();
  await expect.poll(() => statusBodies.some((body) => body.action === 'ignore' && body.stage === 'process')).toBe(true);
  await expect(page.getByText('已忽略处理', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '忽略AI', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '恢复处理', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '恢复处理', exact: true }).click();
  await expect.poll(() => statusBodies.some((body) => body.action === 'restore' && body.stage === 'process')).toBe(true);
});
