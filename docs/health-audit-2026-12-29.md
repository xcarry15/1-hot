# 全项目体检与冗余清理报告（2026-12-29）

## 结论

以「采集去重 → AI 审核 → 事件聚类/公开 → 推送」「公开端」「后台」「数据维护」「构建部署」「测试」六层核对入口、依赖与运行路径。核心链路完整，没有无入口源码模块、无静态导入环、无未使用依赖；本次只清理确证无引用且 Git 可恢复的死代码与死样式，不改变接口、业务行为、测试强度和数据结构。

- 源码模块：391 个 TS/TSX（另有 6 个图片资源）；静态本地导入 1390 条，弱连通/强连通环 0 个。
- 入口可达性：391 个模块中 390 个可由 `src/app`、`src/instrumentation*`、`src/proxy.ts`、`scripts/`、`prisma/` 到达；剩余 `src/types/next-image.d.ts` 是 CI 类型检查所需的环境声明，按保留项处理。
- 依赖：31 个运行依赖、15 个开发依赖均有仓库内引用；`package.json` / `package-lock.json` 未改动。
- 测试/迁移：25 个有序 migration；默认测试 156 个文件 1106 项、migration 测试 1 个文件 4 项、Playwright 用例 2 个 spec。

## 逐层核查与证据

| 层 | 核查方式与证据 | 结论 |
| --- | --- | --- |
| 采集、去重、AI 审核、发布 | `src/lib/pipeline/*`、`src/lib/execution-*.ts`、`src/lib/event/*`、`src/lib/event-service.ts` 全部被任务入口或测试引用；`tests/article-pipeline-status.test.ts`、`tests/collect-url-dedup.test.ts`、`tests/analyze-provider-failure.test.ts`、`tests/event-clustering.test.ts`、`tests/public-publication-service.test.ts` 覆盖相邻路径 | 无死模块。移除了 `article-skip-reason.ts` 中未被引用的原生 SQL 重复条件（Prisma 条件函数已统一口径）和 `listArticleReviewAudits` 死查询 |
| 公开端 | `tests/architecture-boundaries.test.ts` 校验四个公开入口经 `PublicPageShell` 渲染头尾；`src/pic/**` 6 个图片均被页面/manifest/layout 引用；`globals.css` 自定义类逐一类名检索 | 无死资源。移除无引用的 `.public-mobile-nav-enter` 选择器/规则（`public-mobile-navigation` 容器仍在使用） |
| 后台 | `src/components/admin-shell.tsx`、`settings-tab.tsx` 的 `import()` 动态加载全部可解析；工作台、设置、来源、关键词、看板、工具中心组件均有入口 | 移除无调用客户端包装 `confirmEventIndependent`、死类型/死 re-export 与工作台死类型；后台 API 路由与页面行为未改 |
| 数据维护 | `scripts/*.ts` 与 `package.json`、README、`bat/`、CI 对照；`prisma/migrations` 25 条与 `tests/migrations.test.ts`；备份/清理/归档脚本按运维工具保留 | 无废弃脚本。`archive-raw-content.ts` 为手动运维工具，文档/注释自述用途，保留 |
| 构建部署 | 逐包检索 `src/tests/scripts/prisma/config`；`install-dependencies.sh` 被 CI/部署调用；`deploy-production.sh`、`init-production.sh` 被 README/`bat/`/workflow 引用 | 无无用依赖/废弃部署文件。发现 CI 手动部署测试并发参数不一致，列入建议 |
| 测试 | `tests/repo-hygiene.test.ts` 保护忽略规则；157 个测试文件（含 migration）均有对应源码/契约；未删除或弱化任何断言 | 测试强度保持；发现默认 Prisma mock 覆盖落后于 schema，列入建议 |

## 本次清理明细

共修改 17 个已跟踪文件（净删除约 110 行），并新增本报告：

- `src/contracts/state.ts`：删除零引用 `JOB_TYPE_CODEC` / `JobTypeValue`、`EVENT_STATUS_VALUES` / `EVENT_STATUS_CODEC` / `EventStatus`、`EVENT_REVIEW_STATUS_VALUES` / `EVENT_REVIEW_STATUS_CODEC` / `EventReviewStatus`；`PUBLIC_OVERRIDE_CODEC` 改为字面量联合推导 `PublicOverride`。
- `src/contracts/workflow.ts`：删除零引用 `ARTICLE_FETCH_STATUSES` / `ARTICLE_PUBLIC_OVERRIDES` / `ARTICLE_PUBLIC_STATUSES`、对应类型别名及 `isArticleFetchStatus` / `isArticlePublicOverride` / `isArticlePublicStatus`（保留实际使用的 `ArticleFetchStatus`、AI/聚类状态契约）。
- `src/lib/article-skip-reason.ts`：删除零引用 `TECHNICAL_SKIP_SQL`、`CONTENT_SHORT_SKIP_SQL`。
- `src/lib/article-review-service.ts`：删除零引用 `listArticleReviewAudits`。
- `src/lib/prompts.ts`：删除零引用 `ScoreWeightMeta`、`ScoreWeightKey`。
- `src/lib/settings-crypto.ts`：删除零引用 `readEnvelopeKeyId`。
- `src/lib/tool-directory-schema.ts`：删除零引用 `ToolReorderInput`、`ToolCategoryReorderInput`。
- `src/features/events-api.client.ts`：删除零引用单篇确认包装 `confirmEventIndependent`（对应 API 路由保留）。
- `src/features/settings-api.client.ts`：删除零引用 `SettingsSaveResult` 与未使用类型再导出 `ProxyBatchTestResult`。
- `src/components/crawl-log/types.ts`：删除零引用 `SessionStats`、`StageKey`、`StageLoading`、`EMPTY_STAGE_LOADING`。
- `src/components/crawl-log/use-crawl-log-snapshot.ts`：删除无消费方的 `CrawlLogSnapshot` / `JobSnapshot` / `fetchCrawlLogSnapshot` 再导出。
- `src/components/intelligence-inbox/types.ts`：删除零引用 `EventKeyParts`。
- `src/components/intelligence-inbox/utils.ts`：从汇总导出中移除仅内部使用且外部无引用的 `asAuditRecord`、`clusterAuditRelatedTitle`、`selectedAuditCandidate`（实现保留并继续内部调用）。
- `src/components/sources/types.ts`、`src/components/settings/types.ts`：移除无消费方的类型再导出。
- `src/app/globals.css`：移除无引用的 `.public-mobile-nav-enter` 动画声明/引用。
- `README.md`：修正 `docs/` 目录说明为「审计、整改与调研记录」，与现有文档一致。

收益：减少误导性死入口与重复口径、缩小模块对外表面；不改变请求/响应、数据库、调度、公开页面或鉴权行为。未引入产品依赖或锁文件变更。

## 保留项与原因

- 未跟踪/忽略文件一律未动：业务 SQLite、`.env`、构建产物 `.next`、`tsconfig.tsbuildinfo`、本地审计清单与 `宣传视频/` 素材、备份/导出目录。
- `src/types/next-image.d.ts`：`next-env.d.ts` 在 `.gitignore` 中；临时副本移除二者后 `tsc --noEmit` 报 8 处图片模块 TS2307，证明该文件是全新检出/CI 类型检查依赖，保留。
- `scripts/archive-raw-content.ts`、`deploy/pm2-logrotate.conf`、`scripts/init-production.sh` 等：手动运维/生产部署工具，虽不被应用代码导入，但属于运行维护契约，保留。
- `bat/`、`docs/` 历史调研与旧审计、`CHANGELOG.md`：跨平台操作说明与历史记录，保留。
- 后台 API 路由（含单篇确认、导出取消/重试等）与共享契约中供内部使用或运维的常量：属于接口面，未按“无前端调用”删除。
- `src/components/ui/*` 中未被当前页面使用的通用子组件导出（如 `CardFooter`、`SelectGroup`）：shadcn 基础组件库表面，体量小、无运行成本，保留。
- `tests/setup.ts` 的默认 Prisma mock 与所有测试文件：保护不降级，未删改。

## 分级建议（本次未改）

- **P2｜CI 手动部署并发参数不一致**：`.github/workflows/ci.yml:39` 使用 `npm test -- --maxWorkers=1` 并注明共享 SQLite 触发器竞态，但 `.github/workflows/deploy.yml:115` 手动部署门禁执行 `npm test`（默认并发）。建议改为同样的 `--maxWorkers=1`，避免共享测试库偶发失败。
- **P2｜测试默认 Prisma mock 漂移**：`tests/setup.ts` 覆盖 19/30 个 schema 模型；未覆盖 `eventInteractionDaily`、`articleReviewAudit`、`articleDiscovery`、`discardedItemOccurrence`、`keywordCandidate`、`aiProviderState`、`exportJob`、`visitSession`、`visitEvent`、`visitToolDaily`、`publicFeedVersion`。相关测试目前通过真实 SQLite 或局部 mock 避开了缺口，但新增服务分支易在默认 mock 下得到 `undefined`。建议补 mock 或统一测试用 Prisma 代理。
- **P3｜大文件与局部重复**：`src/lib/export/export-workbook.ts`（1324 行）、`src/lib/push/delivery.ts`（812 行）、`src/lib/dashboard-analytics-service.ts`（805 行）、`src/lib/event/event-cluster-evidence.ts`（755 行）职责集中，后续改动前建议按现有服务边界拆分；`src/components/crawl-log/article-row.tsx:196` 与 `:213` 两段阶段忽略渲染重复，`src/app/api/data-export/[id]/cancel/route.ts` 与 `retry/route.ts`（各 19 行）样板相近，可在下次触及对应功能时抽复用。
- **P3｜未使用但仅导出的内部常量/UI 原语**：如 `contracts/*` 中仅本文件使用的阈值/长度常量、`src/components/ui/*` 的完整导出。当前不影响功能与打包结果，建议随相关模块下一次修改一并收紧，不做批量机械删除。

## 验证与边界

- 隔离环境：所有命令使用临时 `DATABASE_URL=file:/tmp/opencode/1hot-audit/...`；生产构建在 `/tmp/opencode/1hot-audit/build` 源码副本中执行，未覆盖仓库现有 `.next`，未读写 `db/custom.db` 或 `.env`。
- 已执行证据（本地）：
  - `npm run lint`：通过。
  - `npm run typecheck`：通过（含清理后契约类型）。
  - `DATABASE_URL=file:/tmp/opencode/1hot-audit/test.db npm test -- --maxWorkers=1`：156 个文件、1106 项测试通过。
  - `DATABASE_URL=file:/tmp/opencode/1hot-audit/test-migrations.db npm run test:migrations`：1 个文件、4 项通过。
  - 隔离副本 `db:migrate:deploy` → `db:seed`（19 个默认工具）→ `npm run build`：成功生成生产构建。
  - 交付前按本机约定执行 `dev accept 1`（结果与验收编号见交付说明）。
- 未验证/边界：未调用真实 AI/Webhook/代理/外部抓取；未操作线上数据、生产部署、PM2、Git 提交/推送；未重新做浏览器截图/交互回归（本次仅移除未被引用的 CSS 类并删除死导出，无可见 UI 或接口行为改动）。本报告不宣称能证明项目不存在未知缺陷。
