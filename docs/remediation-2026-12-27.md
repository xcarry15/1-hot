# 本体论审计整改记录（2026-12-27）

基线：`1aa4f97`。整改前已将项目代码（含 `.git`、`prisma/`、`db/`、`docs/` 等，排除 `node_modules/.next/test-results`）打包到本地备份：
`/tmp/opencode/backup/1-hot-code-20261227-001455.tar.gz`。

## 前置规则定案

| 主题 | 采用规则 | 依据/边界 |
|---|---|---|
| 09 内容不足 | `content_short` 归业务内容门槛，不进入技术队列/技术重置；仅 `technical_exhausted` 计技术放弃 | 避免同时进入技术队列与低质量清理 |
| 12 低置信三态 | `lowConfidenceReviewStatus = pending / confirmed / ignored`，独立于 04 聚类复核；AI 重跑重置 pending | 不修改 `aiConfidence`，不自动重跑 |
| 17 `publicOverride` 作用域 | 选择文章级覆盖；换代表/移动有确认提示，写入 `ArticleReviewAudit(kind=public_override)` | 历史公开/撤回时间只保留事实 |
| 18 渠道门禁/技术忽略 | 公开/自动推送/直接推送分别有门禁；自动推送受阶段忽略阻断，`manual_force`/`repush_all` 显式确认后可越过渠道门但不可越过基础资格 | 技术忽略按阶段隔离 |
| 22/23 推送四模式 | `normal`/`retry_failed` 均执行重复阻断（按目标）；`manual_force` 需对 unknown 显式确认；`repush_all` 需显式风险确认 | 阻断独立字段，不写 `pushRetryCount` |
| 25 目标身份 | 新目标使用域分离完整 SHA-256 `urlHash`，兼容历史 16 位截断哈希；URL 变化生成新目标且旧历史保留 | 不输出明文 Webhook |
| 01/02 | 按审计建议暂缓 Event 强唯一身份与多对多成员表 | 维持代表唯一与单主事件不变量 |

## 逐项落地摘要

- **01/02（P3 暂缓）**：未引入 Event 物化身份/强唯一或 Article 多对多成员表。
- **03**：`releaseRepresentativeOwnership` 返回受影响 Event，写入释放审计并递归重算/刷新公开；`setEventRepresentative` 重算被释放 Event。
- **04**：普通 `move/split/merge` 不再自动把 `needs_review` 改成 `clustered`；新增显式 `confirmClusterReview`（独立/归入已确认事件）与审计；旧确认入口保留并写审计。
- **05**：`getEventArticles` 服务端产出 `recommendedCandidateEventId`、过滤无效/无代表候选、统一 `selectedCandidateEventId` 与候选标题；前端只渲染服务端结果。
- **06**：空 Event 使用 `status=archived` + `archivedAt`，真实合并保留 `merged`/`mergedIntoId`；UI/导出标签区分。
- **07**：投递状态查询沿合并血缘递归继承目标结果（不搬迁历史 Delivery）；`retry_failed` 可补发失败目标，unknown 需人工确认；新增/恢复目标从 `never_attempted` 开始，不自动补历史；查重按目标阻断且不误拦未发送目标。
- **08**：`updateArticlePublicationMetadata` 统一采集/详情/日期修复入口，重算 Event 首末时间并刷新公开投影。
- **09**：新增 `Article.skipCode` 与 `article-skip-reason` 模块；写入稳定码并兼容旧中文行；技术队列/原生 SQL/workflow/重置/维护清理/看板/筛选/UI 全部切换；内容不足与技术放弃分离。
- **10**：合并 AI 重置契约，保留人工覆盖字段；重跑前清理非覆盖 AI 字段，重建评分同步 `aiSnapshot`。
- **11**：AI 失败与重试耗尽不再把 `[AI 处理失败]` 写入业务摘要，失败由 `aiStatus/aiError` 表达。
- **12**：新增低置信处置字段与 `setLowConfidenceDisposition` 服务/API；队列只保留 `pending`，确认/忽略写审计且不伪造置信度；人工重分析重置为待复核。
- **13**：所有 skipped 路径保留/记录最近快照并使生效身份为空；新增 `restoreArticleIdentityFromSnapshot` 人工恢复入口；重置契约统一。
- **14**：统一推送默认阈值 75；评分重建同步当前列与 `aiSnapshot`；文档化 AI 原始分/策略生效分/渠道资格口径，未新增历史快照表。
- **15**：品牌集合规范化（JSON/竖线/逗号及数组内嵌分隔符）；AI/人工写入统一序列化；搜索、同品牌召回按规范化 token。
- **16**：公开状态迁移统一到 `transitionPublicLifecycle`；B1 必要入口（删除 reconcile→refresh、空 Event/修复 Job、merge、AI 重置、来源释放）走统一幂等迁移，AI 重置改用公开刷新服务。
- **17**：选择文章级 `publicOverride`；变更写审计，换隐藏代表/移动有确认与范围提示。
- **18**：代表选择优先可公开来源；自动推送受阶段技术忽略阻断，人工模式显式覆盖；公开/推送门禁原因已有结构化原因码。
- **19**：实现 `unpublished/published/revoked` 幂等表：从未公开不写撤回时间；已公开仅一次转 revoked 且不覆盖撤回时间；重新公开清撤回时间；Article 投影同步。
- **20**：新增迁移扩展公开指纹触发器列（展示/排序/资格字段），保留现有 SQL/Prisma 等价性测试。
- **21**：新增统一 `delivery-summary` 三类口径（当前完成/历史发送/自动资格）；Excel `pushed` 筛选、行结论、摘要与说明共用；`pushed=yes` 只代表当前启用目标全部成功。
- **22**：四模式查重矩阵落地；`normal/retry_failed` 按目标重复阻断，`manual_force` 可显式覆盖并留痕，`repush_all` 需风险确认。
- **23**：阻断（重复/unknown/人工）独立写 `pushBlockedReason/At/By`，真实失败保留 `pushRetryCount` 递增与退避；批量 unknown 不再伪造失败计数。
- **24**：目标状态返回发生时 `latestRepresentativeArticleId`；技术队列/crawl-log 按发生时代表归属推送失败；文章详情 PushLog 按 eventId 或 representativeArticleId 查询历史；PushLog 固化来源/标题/URL。
- **25**：目标身份改为域分离完整 SHA-256，兼容旧 16 位哈希；重复 URL 解析到同一目标，改备注不改身份，URL 变更保留旧目标历史。
- **26**：目标状态区分租约内 `sending` 与过期/恢复 `unknown`；跨模式/内容版本在发送前共享活跃 sending 互斥。
- **27**：新增 `article_discoveries` 与 `discarded_item_occurrences`；后续来源不覆盖首见 Article/DiscardedItem 归属；来源回收后重算受影响 Event/公开。
- **28**：常规 process 空正文重置只针对未归属、未公开、聚类 pending 历史行；详情正文变化会失效下游状态并重算 Event/公开。
- **29**：新增 `Article.technicalIgnoredStages`，忽略/恢复按阶段隔离并写审计；workflow 认领只清对应阶段。
- **30**：Job result 写入 `schemaVersion=1`；full 任务固化运行时启用 `sourceIds`；读取端兼容旧形状；历史 `completed` 保持兼容。
- **31**：Excel 互动列改读 `EventInteractionDaily`：代表行填 Event 计数（含飞书列），非代表行留空；旧 Article 计数列不再作为导出真相；公开互动只计一次。
- **32**：飞书链接 v2 签名固化发送时 Event/来源/URL，兼容旧 v1；工具访问名称优先当前工具目录名，回退最新日表名；看板推送来源优先 PushLog 发送时快照。

## 迁移

新增有序 migration：

- `20261227000000_ontology_remediation`：判断题/状态字段、`article_review_audits`、`article_discoveries`、`discarded_item_occurrences`、PushLog 发生时字段，并回填旧跳过码。
- `20261227010000_push_override_audit`：人工覆盖审计字段与 PushLog mode/overrideReason。
- `20261227020000_technical_ignore_stages`：阶段忽略字段并回填旧全阶段忽略行。
- `20261227030000_public_feed_trigger_fields`：扩展公开指纹触发器更新列。

## 验证

- `npm run lint`
- `npm run typecheck`
- `npm run test:migrations`（4 项迁移/公开指纹/投递 SQL/增量迁移通过）
- `npm test`（默认套件，含新增 `ontology-remediation`、`push-remediation`、`review-remediation`、`export-remediation`）

未验证范围：线上数据分布/历史行覆盖、真实飞书发送、生产部署与迁移切换；仅本地静态与自动化验证。

## 第二轮：交互补齐与业务决策定案（2026-12-27）

### 业务决策
- **01/02 Event 身份与多主题**：维持 Article 单主事件模型；不新增 Event 物化规范身份/强唯一约束，不新增多对多成员表。继续使用确定性 `eventKey` + 聚类一致性修复 Job 收敛；多主题标题按现有规则进入待复核或独立事件。
- **17 `publicOverride` 作用域**：定为**文章级覆盖**。隐藏文章不会隐藏整个 Event；更换被隐藏的代表文章后有明确确认提示，并写 `ArticleReviewAudit(kind=public_override)`。若未来业务需要“隐藏事件”，再单独立项做事件级覆盖与审计。
- **27 删除来源接管**：仅允许同来源 URL 的新来源在列表解析成功后接管已删除来源的文章；不做跨 URL/跨来源的隐式接管。后续多来源发现与丢弃记录分别写入 `article_discoveries`、`discarded_item_occurrences`。
- **30 Job 终态语义**：新任务只写 `succeeded`；历史 `completed` 仅作只读兼容（`isSucceededJobStatus`），不再产生新 `completed` 写入。Job result 读取统一到 `parseJobResult`，非法 JSON 返回 `null`，旧形状保持原字段。
- **32 历史归属**：飞书 v2 链接固化发送时 Event/来源/URL；PushLog 固化发送时来源/标题/URL；热门文章榜仍展示“当前代表标题”，不改写历史事件互动归属，历史无法还原字段按当前/未知展示，不新增全量快照表。

### 前端交互补齐
- **低置信三态**：工作台审核面板与文章库低置信队列支持“确认此分析 / 忽略低置信”，写审计并即时移出待复核队列（队列查询仅取 `lowConfidenceReviewStatus=pending`）。
- **聚类复核显式确认**：待复核文章既可在工作台“确认独立事件/拆分”，也可搜索并显式确认归入已确认目标事件；不再依赖普通移动/拆分自动解除。
- **阶段级技术忽略/恢复**：工作台文章行按 `process/ai/cluster/push` 展示问题阶段按钮与已忽略阶段恢复按钮，API 传对应 `stage`，不再只能整篇忽略。
- **AI 快照恢复身份**：skipped 文章在审核面板提供“从快照恢复身份”入口，调用 `/api/articles/[id]/review` 的 identity restore。
- **本地资源忽略**：审计清单与 `宣传视频/` 已加入 `.gitignore`，不入库、不随部署包发布。

### 第二轮验证
- `npm run lint`、`npm run typecheck` 通过。
- `npm test -- --maxWorkers=1`：153 个测试文件、1084 项测试全部通过。
- `npm run test:migrations`：4 项迁移/公开指纹/投递 SQL/增量迁移通过。
- 生产构建与本地临时数据库 E2E（Playwright）：8 项全部通过，新增覆盖低置信处置、待复核显式归入、快照身份恢复、阶段级技术忽略/恢复。

## 第三轮：按复核建议补强高风险边界（2026-12-27）

- **07 合并血缘查重**：`findRecentPushedEventDuplicate` 的窗口条件改为查询 Event 自身及有界合并血缘（3 层）内的 `pushedAt`/成功 Delivery；投递层仍按目标判断重复成功，不误拦尚未向该目标发送的新事件。人工补发支持 `targetIds` 显式限定目标并写入覆盖审计。
- **21/31 看板与导出统一**：
  - 看板当前推送统计改用当前启用目标全部成功的统一投递摘要，不再以 `pushedAt` 是否非空代替；历史来源优先取 PushLog 发送时快照；每日推送数按当前完成时间归档。
  - Excel 互动日表聚合在来源筛选时按发生时 `sourceId` 过滤；新增“互动历史覆盖说明”，当 Event 累计互动高于日表覆盖且未按范围/来源裁剪时标记历史缺失/未知。
  - 看板推送事件查询沿有界合并血缘识别范围内完成动作。
- **12/04 审计导出**：Excel 新增“复核审计”工作表，导出 `ArticleReviewAudit`（低置信、聚类复核、快照恢复、公开覆盖），格式版本升至 8。
- **11 历史占位清理**：新增 migration `20261227040000_clean_ai_failure_placeholder`，清理未被人工覆盖的历史 `[AI 处理失败]` 摘要。
- **13 快照契约统一**：AI 重置不再清空 `aiSnapshot` 与人工覆盖列表，最近 AI 证据保留用于恢复。

### 第三轮验证（本地）
- 新增/更新 targeted tests：`event-clustering-service`（合并血缘查询）、`database-transactions-sqlite`（合并来源重复召回）、`push-remediation`（显式目标补发）、`dashboard-analytics-service`（当前启用目标全部成功与历史来源快照）、`export-remediation`/`data-export-workbook`（复核审计/历史覆盖/来源筛选）、`ontology-remediation`（快照保留）。
- `npm run test:migrations` 4 项通过；`database-transactions-sqlite` 89 项通过。
- `npm test -- --maxWorkers=1`：153 个测试文件、1090 项测试通过。
- 生产构建与本地临时库 Playwright E2E：8 项通过。