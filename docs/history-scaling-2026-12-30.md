# 历史规模稳定性改造（2026-12-30）

## 目标与边界

目标：历史文章增长 100 倍、每日新增保持相同时，日常调度固定链路（采集后的待处理/时间修复 → AI 待办 → 聚类队列 → 重算/发布 → 技术恢复/推送检查/孤儿 Job 回收）的资源占用基本稳定。

约束：不增加运行资源依赖、不降低业务正确性、不截断候选或历史、不改变公开列表修订指纹、保留历史补处理/撤回/排序/全量语义；只改本地源码、migration、测试与文档，不操作真实业务库或外部服务。

## 问题定位（真实 SQLite EXPLAIN QUERY PLAN / VM steps）

修复前在隔离合成 1x/100x 冷历史库（500/50000 篇）上，以下日常链路会随冷历史线性增长：

| 查询 | 修复前 1x VM | 修复前 100x VM | 修复原因 |
| --- | ---: | ---: | --- |
| process 空正文重置 | 272 | 25,022 | `eventId IS NULL` 误选唯一列索引，扫描历史未归属文章 |
| process 待处理 count | 1,672（全表扫描） | 165,022（全表扫描） | 统计后规划器认为 `fetchStatus` 选择性低而全表扫描 |
| cluster 待办 count/page | 881 / 874 | 85,031 / 85,024 | 通过 `eventId IS NULL` 扫描历史耗尽重试的 failed 文章 |
| 技术失败恢复检查 | 5,078（全表扫描） | 505,028（全表扫描） | 4 路 OR 在统计后被规划为全表扫描 |
| 最近自动采集 Job | 1,121（全表扫描） | 110,021（全表扫描） | `LIKE 'crawl:%' ORDER BY createdAt` 无可用索引 |
| 推送待办检查 | 1,602 | 157,527 | `pushedAt IS NULL` 扫描全部历史未推送低分事件 |
| AI 待办 count | 378 | 35,028 | 同样被 `eventId IS NULL` 索引误导 |
| 推送重复检查标题/候选查询 | 正常 | >120 秒超时（手工 50k fixture） | 候选 Event 递归血缘 OR 无法裁剪且按 id 扫描历史 |

## 最终实现（含审核整改）

1. **Migration `20261230120000_history_scaling_indexes`**
   - `articles_eventId_createdAt_idx`、`articles_eventId_publishedAt_createdAt_idx` 改为仅 `eventId IS NOT NULL` 的部分索引。
   - 新增 `articles_fetchStatus_createdAt_id_idx`（`fetchStatus, createdAt, id`）：同时支持 7 天发布时间修复与待处理页，`ORDER BY createdAt` 对齐；未 ANALYZE 也不扫描全历史。移除被新复合索引覆盖的冗余单列 `articles_fetchStatus_idx`。
   - 新增 `articles_publishedAt_createdAt_id_idx`（`publishedAt, createdAt, id`）：±14 天标题窗口键集分页，覆盖 NULL `publishedAt`、相同时间戳与 id 兜底。
   - 活跃队列部分索引：`articles_process_pending_idx(createdAt DESC)`、`articles_process_reset_idx(fetchStatus)`、`articles_cluster_queue_idx(publishedAt, createdAt)`。
   - 历史资源整改：删去无可用查询的 `articles_brand_createdAt_idx`（品牌过滤均为前导通配 `contains`，无法走 B-tree）、`articles_publicStatus_publicContentUpdatedAt_idx`（该字段仅投影/读取，无过滤或排序）、`articles_aiStatus_createdAt_idx`；把只服务失败重试/非默认状态的 `articles_fetchStatus_nextFetchRetryAt_createdAt_idx`、`articles_aiStatus_nextAiRetryAt_createdAt_idx` 改为窄部分索引：
     - `articles_fetch_failed_retry_idx(nextFetchRetryAt, createdAt) WHERE fetchStatus = 'failed'`
     - `articles_ai_failed_retry_idx(nextAiRetryAt, createdAt) WHERE aiStatus = 'failed'`
     - `articles_ai_pending_retry_idx(nextAiRetryAt, createdAt) WHERE aiStatus = 'pending'`
     - `articles_ai_skipped_idx(createdAt) WHERE aiStatus = 'skipped'`（覆盖原 `aiStatus='skipped'` 的技术队列/低质量清理查询）
     - 注意：SQLite 只有查询中的字面量能蕴含部分索引 predicate；状态相等值在 raw SQL 中使用字面量，规避绑定参数无法匹配 predicate 导致 `no query solution`。
   - `jobs_crawl_createdAt_idx(createdAt)` 仅 `crawl:%`；`jobs_active_lease_idx(leaseExpiresAt)` 仅 `status IN ('running','cancel_requested')`。
   - `events_pushedAt_nextPushRetryAt_idx` 改为 `events(pushedAt) WHERE pushedAt IS NOT NULL`；`events_mergedIntoId_idx` 仅 `mergedIntoId IS NOT NULL`。
   - `push_deliveries_succeeded_sentAt_idx(sentAt)` 仅 `status = 'succeeded'`。
   - `events_push_queue_idx`（`pushedAt,status,clusterReviewStatus,pushBlockedReason,pushRepEligible,pushRepScore,pushRepRelevance`）仅 `pushedAt IS NULL` 且 active/confirmed/未阻断/静态可推送事件。
   - Event 增加 `pushRepScore/pushRepRelevance/pushRepEligible`，资格 SQL 集中在视图 `event_push_rep_state`，触发器（事件新增/换代表、文章关键字段更新、文章删除、来源软删除）只引用视图，`WHEN` 过滤无变化更新，避免重复资格 SQL 与无意义写。
   - 未新增任何覆盖全冷历史的推送/队列宽索引。

2. **服务层固定查询（保证未 ANALYZE 也命中）**
   - `src/lib/pipeline/process.ts`：空正文重置使用 `INDEXED BY articles_process_reset_idx`；失败重试使用 `INDEXED BY articles_fetch_failed_retry_idx`；待处理 count 使用 `INDEXED BY articles_process_pending_idx`；时间修复先按 `INDEXED BY articles_fetchStatus_createdAt_id_idx` 分页读取轻量字段，筛选出需修复文章后再按主键批量读取这些文章的 `rawContent`，不把整周原文或普通行 HTML 装入内存。
   - `src/lib/pipeline/analyze.ts`：AI 待办 count/取批使用 `INDEXED BY articles_clusterStatus_nextClusterRetryAt_createdAt_idx` 的固定参数化 SQL，取批先查 ID 再按 ID 取完整字段并保持 createdAt 顺序；不再依赖规划器对 `fetchStatus` 的统计估算。
   - `src/lib/pipeline/cluster.ts`：待办 count/page 使用 `INDEXED BY articles_cluster_queue_idx`，并将重试上限写成字面量以满足部分索引 predicate 匹配。
   - `src/lib/technical-work-queue-service.ts`：4 路 `UNION ALL ... LIMIT 1`，分别命中 failed/pending/AI 重试部分索引及聚类失败索引。
   - `src/lib/scheduler.ts`：最近自动抓取 Job 使用字面量 `LIKE 'crawl:%'` 查询命中部分索引；`src/lib/execution.ts`：孤儿 Job 回收使用 `INDEXED BY jobs_active_lease_idx`。
   - `src/lib/event-clustering-service.ts`：
     - **近期推送候选**：`resolveRecentPushedEventIds` 改为单语句参数化递归 CTE（seed = 近期 `pushedAt` 或近期成功投递，沿 `mergedIntoId` 向上展开最多 3 层），使用固定索引；移除所有 `.catch(()=>[])`/可选吞异常路径，数据库错误直接上抛；单语句保证与 `recentPushLineageWhere(depth=3)` 同快照等价。`findRecentPushedEventDuplicate` 仍保留原完整血缘谓词。
     - **标题候选**：把原 `OR (publishedAt 区间 | publishedAt IS NULL AND createdAt 区间) + ORDER BY` 拆成 NULL 与非空两个互斥有界 range，均按 `(publishedAt, createdAt, id)` 索引做参数化 keyset 分页，每页严格 500 行；NULL 组先分页，非空组再分页，覆盖相同时间戳与 id 兜底。收集完成后按 UTF-8 二进制 id（`Buffer.compare`）排序还原原 id 升序匹配次序与结果；最终 Event 资格仍由完整 `baseWhere` 查询裁定。
   - `src/lib/push/policy.ts`：推送查询统一改为 `INDEXED BY events_push_queue_idx` 的参数化 SQL（`hasDuePushableEvent` / `findPushableEventBatch` / `countPushableEvents`），完整保留 `representativeArticle` 与来源/技术忽略门禁；状态/空串等部分索引 predicate 字段使用字面量。`pushableWhere` 保留作口径契约与测试。`scheduler.ts`、`push/batch.ts`、`push-bridge.ts`、`score-policy-service.ts` 使用新检索函数。

3. **测试/工具/文档**
   - 新增 `tests/history-scaling.test.ts`：真实 SQLite 验证触发器物化、近期推送候选解析（直接推送、成功投递、3 层血缘、过期/4 层排除）、近期重复 Event 识别、真实跨 500 篇含 NULL/相同时间的键集分页、未 ANALYZE 与 ANALYZE 后的参数化计划（修复/推送/标题首屏与游标/NULL/非空/部分重试索引/AI 计数）、旧索引移除与部分索引存在性、真实仓库推送函数执行。
   - `tests/event-clustering-service.test.ts` 增补：NULL 与非空相同发布时间页边界、近期推送候选查询失败必须抛错不得漏防重；`tests/crawler-process-keyword.test.ts` 覆盖发布时间修复轻量扫描与按主键读取 `rawContent`；`tests/analyze-provider-failure.test.ts`、`pipeline-source-eligibility.test.ts`、`push-batch.test.ts`、`scheduler-maintenance.test.ts` 等更新为覆盖固定索引 SQL 与新检索函数，未弱化既有断言。
   - 新增 `scripts/measure-history-scaling.ts`（`npm run measure:history-scaling`）：隔离临时 SQLite，1x/100x 同密度历史、相同近期/新增集，运行真实业务函数并比较结果、耗时、CPU、RSS 和确定性 SQLite VM steps。
   - 新增 `scripts/measure-history-footprint.ts`（`npm run measure:history-footprint`）：同一 5000 篇 fixture 分别由旧/新 schema migration 建库，对比 dbstat 页数、索引页和固定新增 1 篇 WAL 字节/帧数；任一指标新 schema 超过旧 schema 时退出码非零。

## 1x / 100x 测量结果

命令：`npm run measure:history-scaling`（临时库自动清理）。

- 1x：500 篇历史文章（10 篇/天），100x：50,000 篇（相同 10 篇/天密度，时间向前延伸 100 倍）。
- 两个规模都包含相同固定近期活动集：30 篇近 14 天事件（其中 5 篇近期已推送）、相同 1 篇新增待聚类文章。
- 结果一致性：所有阶段返回值完全一致；固定新增文章均产生 `total=1, processed=1, errors=0`，聚类创建 action=create，事件发布 `active/published`，`pushRepEligible=true, pushRepScore=85`，聚类后待推送数均为 1。

| 阶段（100x 与 1x 比值） | 1x wall/cpu ms | 100x wall/cpu ms | 100x/1x wall | 结果一致 |
| --- | ---: | ---: | ---: | --- |
| processAllPending（无待办） | 9.81 / 9.15 | 8.76 / 9.21 | 0.89 | 是 |
| analyzeAllPending（无待办） | 4.07 / 4.24 | 3.92 / 4.08 | 0.96 | 是 |
| clusterAllPending（无待办） | 1.46 / 1.30 | 1.74 / 1.33 | 1.19 | 是 |
| hasDueTechnicalRecovery | 1.19 / 0.85 | 0.94 / 0.96 | 0.79 | 是 |
| maybeEnqueueCrawl（未到期） | 1.33 / 1.50 | 5.17 / 7.16 | 3.89（VM 13/13，单次测量，差异原因未确定） | 是 |
| previewPushDelivery（无待推） | 1.69 / 1.76 | 1.83 / 1.92 | 1.08 | 是 |
| findRecentPushedEventDuplicate | 41.39 / 52.00 | 37.63 / 46.48 | 0.91 | 是 |
| clusterAllPending（固定新增 1 篇） | 109.54 / 97.78 | 97.09 / 93.73 | 0.89 | 是 |
| previewPushDelivery（新增 1 条待推） | 1.55 / 1.66 | 1.72 / 1.84 | 1.11 | 是 |

确定性 SQLite VM steps（同一测量脚本，1x 与 100x 完全相同，比值 1.00）：

| 语句 | 1x | 100x |
| --- | ---: | ---: |
| process_reset_update | 28 | 28 |
| process_pending_count | 14 | 14 |
| repair_dates_window（轻量字段） | 490 | 490 |
| repair rawContent 批量读取（按主键） | 不在规模热点，仅处理需修复行 | — |
| title_window_null_page | 18 | 18 |
| title_window_nonnull_page | 615 | 615 |
| title_window_null_cursor_page | 20 | 20 |
| title_window_nonnull_cursor_page | 61 | 61 |
| cluster_queue_count | 20 | 20 |
| cluster_queue_page | 13 | 13 |
| technical_recovery | 31 | 31 |
| crawl_job_latest | 13 | 13 |
| pushable_first | 27 | 27 |
| analyze_count | 19 | 19 |
| analyze_page | 18 | 18 |

标题查询已验证两条分支与游标页均走 `SEARCH articles USING INDEX articles_publishedAt_createdAt_id_idx`，不再出现 `SCAN USING INDEX`，且 1x/100x VM steps 均为常数；跨页结果由 `tests/history-scaling.test.ts` 真实跨 500 篇 NULL/相同时间数据验证。

修复前 cold-history fixture 对照：上述重置/待办/聚类/技术恢复/Job/推送/AI 查询的 100x VM 为 25k–505k（约 1x 的 15–99 倍）；修复后全部为常数且 1x/100x 相同。推送重复检查在 50k 老历史上原先手工脚本 >120s 超时，修复后固定近期集实测 37.63ms（100x）。

## 索引与写入资源核算（相同 fixture 对照旧/新 schema）

命令：`npm run measure:history-footprint`（临时库自动清理，输出可复核；旧/新任一总页或固定新增 WAL 增加即失败）。

fixture：5000 篇历史文章 + 5000 个 Event + 1000 个历史 Job + 5000 条成功 PushDelivery；两侧同一 seed、ANALYZE 后 VACUUM、4096 字节页。

| 指标 | 旧 schema | 新 schema | 差值 |
| --- | ---: | ---: | ---: |
| 全部 dbstat 页 | 1,576（6,304 KB） | 1,544（6,176 KB） | **-32 页 / -128 KB（-2.0%）** |
| 索引数量（含 autoindex） | 101 | 109 | +8 |
| 索引总页 | 798（3,119 KB） | 758（2,961 KB） | **-40 页 / -156 KB** |

新增/替换索引中占用（4KB 页）：
- `articles_fetchStatus_createdAt_id_idx` 37、`articles_publishedAt_createdAt_id_idx` 32（时间窗与排序必需）；
- `push_deliveries_succeeded_sentAt_idx` 15、`events_pushedAt_nextPushRetryAt_idx`（部分非空）12；
- `events_push_queue_idx` 9；`jobs_crawl_createdAt_idx` 4；
- 其余活跃/部分索引均为 **1 页**：`articles_process_pending_idx`、`articles_process_reset_idx`、`articles_cluster_queue_idx`、`articles_fetch_failed_retry_idx`、`articles_ai_failed_retry_idx`、`articles_ai_pending_retry_idx`、`articles_ai_skipped_idx`、`jobs_active_lease_idx`、`events_mergedIntoId_idx` 等。
- 抵消项：原全量 `articles_fetchStatus_nextFetchRetryAt_createdAt_idx`、`articles_aiStatus_nextAiRetryAt_createdAt_idx`、`articles_fetchStatus_idx`、`articles_aiStatus_createdAt_idx`、`articles_brand_createdAt_idx`、`articles_publicStatus_publicContentUpdatedAt_idx` 已删除，索引总页净减少 40 页。

固定新增 1 篇文章（insert article + insert event + update article cluster/publication），同一 WAL 起点（`wal_checkpoint(TRUNCATE)` + `wal_autocheckpoint=0`），3 次重复完全一致：

| 写入指标 | 旧 schema | 新 schema | 差值 |
| --- | ---: | ---: | ---: |
| 提交后 WAL 字节 | 193,672 | 156,592 | **-37,080** |
| frame 数 | 47 | 38 | **-9** |

结论：在相同 5000 篇 fixture 下，新 schema 总页数 **-32 页（-2.0%）**、索引总页 **-40 页**；固定新增 1 篇（含新触发器物化）WAL **少 9 帧（-36 KB）**，均不高于旧 schema，满足资源不增加目标。

## 未 ANALYZE 与真实参数化计划验证

`tests/history-scaling.test.ts` 在真实 SQLite 上使用 Prisma `$queryRawUnsafe` 绑定参数执行 `EXPLAIN QUERY PLAN`，在 **删除 `sqlite_stat1`（未 ANALYZE）** 与随后执行 `ANALYZE` 两种场景都验证：
- 发布时间修复轻量分页：`articles_fetchStatus_createdAt_id_idx`
- 推送待办：`events_push_queue_idx`（实际参数化查询字面量状态满足部分索引 predicate），并实际执行 `countPushableEvents` / `hasDuePushableEvent` / `findPushableEventBatch` 确认使用新索引路径且返回一致
- 标题窗口首屏与游标分页（NULL 与非空两分支）：`articles_publishedAt_createdAt_id_idx`，均为 `SEARCH` 而非 `SCAN`
- 待处理页：`articles_fetchStatus_createdAt_id_idx`
- 部分重试索引：`articles_fetch_failed_retry_idx`、`articles_ai_failed_retry_idx`、`articles_ai_pending_retry_idx`、`articles_ai_skipped_idx`
- AI 待办计数：`articles_clusterStatus_nextClusterRetryAt_createdAt_idx`
- 递归推送候选 CTE：`events_pushedAt_nextPushRetryAt_idx` 与 `push_deliveries_succeeded_sentAt_idx`

测试还会确认已删除的 6 个旧索引确实从最终 schema 消失，新增重试索引均带 `WHERE` partial predicate。生产启动的 `PRAGMA optimize` 仍保留，但以上关键查询不再依赖 ANALYZE。

## 验证命令与结果

- `npm run lint`：通过。
- `npm run typecheck`：通过。
- `npm test -- --maxWorkers=1`：164 个文件、1157 项通过。
- `npm run test:migrations`：4 项通过（含空库迁移无漂移、增量迁移）。
- `npm run measure:history-scaling`：通过，全部阶段结果一致、VM steps 比值 1.00。
- `npm run measure:history-footprint`：通过，旧→新总页 1576→1544、WAL 47→38 帧。
- `npm run build`：通过。
- `dev accept 1`：通过（见最终交付报告）。

## 验证边界与未验证项

- 测量只使用隔离临时 SQLite，不读写 `db/custom.db`、生产库、真实来源/AI/Webhook；不启动 HTTP、调度器或 PM2。
- 修复前 VM 基准来自旧代码合成 50k fixture；修复后脚本使用同规模但带固定近期活动集的 fixture，修复前后绝对 VM 不可逐行直接对比，但 1x/100x 比值与索引计划变化明确。
- 资源核算基于相同 5000 篇合成 fixture 的 ANALYZE + VACUUM 后页数与确定性固定新增 DML 的 WAL 帧数；不代表生产当前数据分布、缓存命中或长期碎片状态，生产升级前仍需备份，并建议在只读副本复核 `sqlite_stat1`/`dbstat`。
- 公开列表指纹计算、历史全量重建/修复、运维归档等显式全量语义未改为截断或变更指纹；这些路径仍按原有全量业务语义运行。
- 未在真实业务库执行 migration/发布。
