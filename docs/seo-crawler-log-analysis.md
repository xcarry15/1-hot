# Baiduspider 离线日志与 sitemap 覆盖分析

`scripts/analyze-search-crawler-logs.ts` 是一个轻量、按需运行的本地脚本，聚焦 **Baiduspider** 访问统计与 **SEO sitemap URL 覆盖**（不是地理地图资源）。它只读取本地 Nginx 日志、本地核验 IP 清单和本地 sitemap XML/URL 清单：

- 不发网络请求，不写数据库，不提供管理接口，不接定时任务或 CI 自动运行。
- 不提交真实日志或带真实日志的报告；输出只含脱敏聚合，不包含原始 IP、查询参数、原始日志行或路径明细。
- 仅凭 `Baiduspider` UA 命中只计入 `uaDeclaredRequests` / `unverifiedUaRequests`；只有请求 IP 命中本地 `--verified` 清单的才计入 `verifiedRequests`。

## 用法

```bash
# 内置合成样本
npm run seo:crawl-log -- --sample --format markdown
npm run seo:crawl-log -- --sample --format json --out /tmp/baidu-sample.json

# 分析本机四个站点日志（含 .log.1、.log.gz 等轮转文件）
npm run seo:crawl-log -- \
  --log-dir /www/wwwlogs \
  --from 2026-12-01 --to 2026-12-31 \
  --verified /tmp/baiduspider-ips.txt \
  --sitemap /tmp/sitemap.xml \
  --out /tmp/baidu-report.json

# 显式指定某站日志文件（可重复）
npm run seo:crawl-log -- \
  --log hot.kfxz.cn=/www/wwwlogs/hot.kfxz.cn.log \
  --log hot.kfxz.cn=/www/wwwlogs/hot.kfxz.cn.log.1.gz
```

四个目标站点为 `hot.kfxz.cn`、`poi.kfxz.cn`、`xzq.kfxz.cn`、`lat.kfxz.cn`。未找到日志时输出 `source: "missing"`、`log file not found` 与 `sitemap.missingLogSites`，不等同于零抓取；存在日志但没有 Baiduspider 命中时输出 `source: "logs"` 和零计数，两者可区分。日期按 `Asia/Shanghai` 的 `YYYY-MM-DD` 闭区间过滤日志时间。

## 输入文件

- **Nginx combined 日志**：解析 `$remote_addr - ... [$time_local] "$request" $status ... "$http_user_agent"`；支持 `.gz` 轮转文件（脚本用 gzip 解压后逐行读取）。畸形行计入 `malformedLines` 并跳过。
- **已核验 IP 清单 `--verified`**：每行一个 IPv4/IPv6 或 IPv4 CIDR，可带 `baiduspider` 前缀与 `#` 注释；也接受 JSON 字符串数组或 `{ "baiduspider": [...] }`。脚本不做在线反向 DNS；请先离线完成反向/正向核验再传入。
- **sitemap 清单 `--sitemap`**：本地 sitemap XML（提取 `<loc>`，支持 XML 实体）或纯 URL 清单文件（每行一个 URL，# 开头为注释）；也支持 `.gz`。脚本不抓取远程 sitemap。

## 输出字段

- `sites[host].crawler`：`uaDeclaredRequests`（Baiduspider UA 命中数）、`verifiedRequests`（UA + 核验 IP 命中）、`unverifiedUaRequests`（仅 UA 命中）、`successfulRequests`（2xx GET/HEAD）、`uniqueSuccessfulUrls`（去重后的 UA 声明成功 URL 数，按主机+路径+查询匹配）、`verifiedUniqueSuccessfulUrls`（仅已核验 IP 的独立成功 URL 数）、`statusClasses`、`statusCodes`。
- `sitemap`：`provided`、`totalUrls`、`observedSuccessfulUrls`、`notObservedUrls`（按 Baiduspider UA 声明观察到的 sitemap URL 覆盖情况）、`observedPercent`；另有 `verifiedMatchedUrls`、`verifiedNotObservedUrls`、`verifiedObservedPercent` 仅按已核验 IP 的独立成功 URL 计算，禁止将未核验 UA 混入已核验覆盖；`missingLogSites` 列出缺日志站点，缺日志不等同于零抓取；`warnings` 记录清单元数据提示。
- `verification`：核验模式、IP 条目数、无效条目数与说明。
- `privacy`：声明未输出原始 IP、查询参数、原始行与路径明细。

## 测试

```bash
npx vitest run tests/seo-crawler-log.test.ts
```

测试使用合成日志/核验清单/sitemap，覆盖 Nginx 解析、`.gz` 轮转、日期区间、CIDR 核验、UA 与已核验区分、XML/URL 清单 sitemap 覆盖、无日志/畸形行、脱敏与 CLI 输出。
