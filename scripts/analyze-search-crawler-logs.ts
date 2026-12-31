/**
 * 按需离线统计 Baiduspider 访问与 sitemap URL 覆盖。
 *
 * - 只读本地 Nginx 日志（支持 .gz 轮转）、本地核验 IP 清单与本地 sitemap XML/URL 清单。
 * - 不发网络请求，不写数据库，不接管理接口/定时任务/CI。
 * - 输出仅含脱敏聚合：不输出原始 IP、查询参数、原始日志行或路径明细。
 *
 * 用法：
 *   npm run seo:crawl-log -- --sample --format markdown
 *   npm run seo:crawl-log -- --log-dir /www/wwwlogs --from 2026-12-01 --to 2026-12-31 \
 *     --verified /tmp/baiduspider-ips.txt --sitemap /tmp/sitemap.xml --out /tmp/baidu-report.json
 */
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { gunzipSync, createGunzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const TARGET_SITES = ['hot.kfxz.cn', 'poi.kfxz.cn', 'xzq.kfxz.cn', 'lat.kfxz.cn'] as const;
export type TargetSite = (typeof TARGET_SITES)[number];

const BAIDU_UA = /Baiduspider/i;
const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx', 'other'] as const;
type StatusClass = (typeof STATUS_CLASSES)[number];

export interface ParsedAccessRecord {
  remoteAddr: string;
  time: Date;
  method: string;
  target: string;
  status: number;
  userAgent: string;
}

interface IpMatcher {
  provider?: string;
  family: 'v4' | 'v6';
  start?: number;
  end?: number;
  exact?: string;
}

export interface AnalyzeInput {
  sample?: boolean;
  logDir?: string;
  siteFiles?: Map<TargetSite, string[]>;
  from?: Date;
  to?: Date;
  verifiedIps?: string;
  sitemapText?: string;
  sitemapSource?: string;
}

function statusClass(status: number): StatusClass {
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500 && status < 600) return '5xx';
  return 'other';
}

function emptyStatusCounts(): Record<StatusClass, number> {
  return { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
}

function decodeXml(value: string): string {
  return value
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/i, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function parseNginxTime(value: string): Date | null {
  const match = /^(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, day, monthText, year, hour, minute, second, sign, offsetHour, offsetMinute] = match;
  const month = MONTHS[monthText];
  if (month === undefined) return null;
  const time = Date.UTC(
    Number(year), month, Number(day),
    Number(hour), Number(minute), Number(second),
  );
  const offset = (Number(offsetHour) * 60 + Number(offsetMinute)) * 60_000 * (sign === '-' ? -1 : 1);
  const result = new Date(time - offset);
  return Number.isNaN(result.getTime()) ? null : result;
}

export function parseNginxLine(line: string): ParsedAccessRecord | null {
  const match = /^(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"([^"]*)"\s+(\d{3})\s+(?:\d+|-)(?:\s+"[^"]*"\s+"([^"]*)")?/.exec(line);
  if (!match) return null;
  const [, remoteAddr, timeText, request, statusText, userAgent = ''] = match;
  const time = parseNginxTime(timeText);
  const requestMatch = /^(\S+)\s+(\S+)\s+\S+$/.exec(request.trim());
  if (!time || !requestMatch) return null;
  const [, method, target] = requestMatch;
  return {
    remoteAddr,
    time,
    method: method.toUpperCase(),
    target,
    status: Number(statusText),
    userAgent,
  };
}

function parseIpv4(value: string): number | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result >>> 0;
}

function parseIpMatcher(raw: string): IpMatcher | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.includes('/')) {
    const [ipPart, prefixText] = value.split('/');
    const prefix = Number(prefixText);
    if (parseIpv4(ipPart) === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const ip = parseIpv4(ipPart) as number;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const start = (ip & mask) >>> 0;
    const end = (start | (~mask >>> 0)) >>> 0;
    return { family: 'v4', start, end };
  }
  const ipv4 = parseIpv4(value);
  if (ipv4 !== null) return { family: 'v4', start: ipv4, end: ipv4 };
  if (/^[0-9a-f:]+$/i.test(value) && value.includes(':')) return { family: 'v6', exact: value.toLowerCase() };
  return null;
}

function matchesIp(matcher: IpMatcher, remoteAddr: string): boolean {
  const address = remoteAddr.trim();
  if (matcher.family === 'v4') {
    const ip = parseIpv4(address);
    return ip !== null && matcher.start !== undefined && matcher.end !== undefined
      && ip >= matcher.start && ip <= matcher.end;
  }
  return matcher.exact === address.toLowerCase();
}

/**
 * 本地已核验 IP/CIDR 清单：每行一个地址/网段，可带 provider 前缀或 # 注释；
 * 也接受 JSON 字符串数组或 { "baiduspider": [...] } 形式。
 */
export function parseVerifiedIps(content: string): { matchers: IpMatcher[]; invalid: number; warnings: string[] } {
  const matchers: IpMatcher[] = [];
  const warnings: string[] = [];
  let invalid = 0;
  const add = (raw: string): void => {
    const matcher = parseIpMatcher(raw);
    if (matcher) matchers.push(matcher);
    else if (raw.trim()) invalid += 1;
  };
  const trimmed = content.trim();
  if (!trimmed) return { matchers, invalid, warnings };
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') add(item);
          else invalid += 1;
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const values of Object.values(parsed as Record<string, unknown>)) {
          if (!Array.isArray(values)) continue;
          for (const value of values) {
            if (typeof value === 'string') add(value);
            else invalid += 1;
          }
        }
      } else {
        warnings.push('verified-ip JSON ignored');
      }
    } catch {
      warnings.push('verified-ip JSON could not be parsed');
    }
    return { matchers, invalid, warnings };
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const parts = line.split(/[\t ]+/);
    if (parts.length === 1) add(parts[0]);
    else if (!parseIpMatcher(parts[0])) add(parts[1]);
    else add(parts[0]);
  }
  return { matchers, invalid, warnings };
}

export function parseSitemapUrls(content: string): { urls: string[]; warnings: string[] } {
  const warnings: string[] = [];
  const text = content.trim();
  if (!text) return { urls: [], warnings };
  const rawUrls: string[] = [];
  if (/<loc[\s>]/i.test(text)) {
    for (const match of text.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
      rawUrls.push(decodeXml(match[1].trim()));
    }
  } else {
    for (const line of text.split(/\r?\n/)) {
      const value = line.trim();
      if (!value || value.startsWith('#')) continue;
      rawUrls.push(value);
    }
  }
  const urls: string[] = [];
  for (const raw of rawUrls) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        warnings.push('ignored non-http sitemap URL');
        continue;
      }
      urls.push(url.toString());
    } catch {
      warnings.push('ignored malformed sitemap URL');
    }
  }
  return { urls, warnings };
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

function normalizeUrlKey(rawUrl: URL): string {
  return `${rawUrl.hostname.toLowerCase()}${normalizePathname(rawUrl.pathname)}${rawUrl.search}`;
}

function normalizeLogTarget(host: TargetSite, target: string): string | null {
  try {
    const url = target.startsWith('http://') || target.startsWith('https://')
      ? new URL(target)
      : new URL(target, `https://${host}`);
    return normalizeUrlKey(url);
  } catch {
    return null;
  }
}

function emptySiteAccumulator() {
  return {
    lines: 0,
    malformedLines: 0,
    requests: 0,
    successfulRequests: 0,
    uniqueSuccessfulUrls: new Set<string>(),
    verifiedSuccessfulUrls: new Set<string>(),
    verifiedRequests: 0,
    unverifiedUaRequests: 0,
    statusClasses: emptyStatusCounts(),
    statusCodes: {} as Record<string, number>,
  };
}

type SiteAccumulator = ReturnType<typeof emptySiteAccumulator>;

function accumulate(
  acc: SiteAccumulator,
  host: TargetSite,
  record: ParsedAccessRecord,
  matchers: readonly IpMatcher[],
  from?: Date,
  to?: Date,
): void {
  if (from && record.time.getTime() < from.getTime()) return;
  if (to && record.time.getTime() > to.getTime()) return;
  if (!BAIDU_UA.test(record.userAgent)) return;

  acc.requests += 1;
  const cls = statusClass(record.status);
  acc.statusClasses[cls] += 1;
  acc.statusCodes[String(record.status)] = (acc.statusCodes[String(record.status)] ?? 0) + 1;
  const verified = matchers.some((matcher) => matchesIp(matcher, record.remoteAddr));
  if (verified) acc.verifiedRequests += 1;
  else acc.unverifiedUaRequests += 1;
  if (cls === '2xx' && (record.method === 'GET' || record.method === 'HEAD')) {
    acc.successfulRequests += 1;
    const key = normalizeLogTarget(host, record.target);
    if (key) {
      acc.uniqueSuccessfulUrls.add(key);
      if (verified) acc.verifiedSuccessfulUrls.add(key);
    }
  }
}

function sampleLogs(): Map<TargetSite, string[]> {
  const line = (ip: string, request: string, status: number, ua: string) =>
    `${ip} - - [10/Oct/2026:10:00:00 +0800] "${request}" ${status} 1234 "-" "${ua}"`;
  const baidu = 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)';
  const google = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
  return new Map<TargetSite, string[]>([
    ['hot.kfxz.cn', [
      line('203.0.113.20', 'GET / HTTP/1.1', 200, baidu),
      line('203.0.113.20', 'GET /news?token=secret HTTP/1.1', 200, baidu),
      line('198.51.100.77', 'GET /news/unverified-article HTTP/1.1', 200, baidu),
      line('203.0.113.20', 'GET /tools HTTP/1.1', 200, google),
      line('203.0.113.20', 'GET /missing HTTP/1.1', 404, baidu),
      'not a valid access log line',
    ]],
    ['poi.kfxz.cn', [line('203.0.113.20', 'GET /poi HTTP/1.1', 200, baidu)]],
    ['xzq.kfxz.cn', [line('203.0.113.20', 'GET /xzq HTTP/1.1', 200, baidu)]],
    ['lat.kfxz.cn', []],
  ]);
}

const SAMPLE_SITEMAP = `<?xml version="1.0" encoding="UTF-8"?><urlset>
<url><loc>https://hot.kfxz.cn/</loc></url>
<url><loc>https://hot.kfxz.cn/news</loc></url>
<url><loc>https://hot.kfxz.cn/tools</loc></url>
</urlset>`;

async function readLogLines(filePath: string, onLine: (line: string) => void): Promise<void> {
  const raw = createReadStream(filePath);
  const stream = filePath.endsWith('.gz')
    ? raw.pipe(createGunzip()).setEncoding('utf8')
    : raw.setEncoding('utf8');
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) onLine(line);
  } finally {
    lines.close();
    raw.destroy();
  }
}

function discoverSiteFiles(host: TargetSite, logDir?: string, explicit?: Map<TargetSite, string[]>): string[] {
  const direct = explicit?.get(host) ?? [];
  if (!logDir) return [...new Set(direct)];
  let names: string[];
  try {
    names = readdirSync(logDir);
  } catch {
    return [...new Set(direct)];
  }
  const discovered = names
    .filter((name) => name.startsWith(host) && /\.log(?:$|[.-])/i.test(name))
    .map((name) => path.join(logDir, name))
    .filter((filePath) => {
      try { return statSync(filePath).isFile(); } catch { return false; }
    })
    .sort();
  return [...new Set([...direct, ...discovered])];
}

function serializeSite(host: TargetSite, acc: SiteAccumulator, source: string, warnings: string[]) {
  return {
    host,
    source,
    warnings,
    lines: acc.lines,
    malformedLines: acc.malformedLines,
    crawler: {
      name: 'Baiduspider',
      uaDeclaredRequests: acc.requests,
      verifiedRequests: acc.verifiedRequests,
      unverifiedUaRequests: acc.unverifiedUaRequests,
      successfulRequests: acc.successfulRequests,
      uniqueSuccessfulUrls: acc.uniqueSuccessfulUrls.size,
      verifiedUniqueSuccessfulUrls: acc.verifiedSuccessfulUrls.size,
      statusClasses: acc.statusClasses,
      statusCodes: Object.fromEntries(Object.entries(acc.statusCodes).sort(([a], [b]) => a.localeCompare(b))),
    },
  };
}

export async function analyzeCrawlerLogs(input: AnalyzeInput = {}) {
  const sample = input.sample === true;
  const verifiedText = input.verifiedIps ?? (sample ? '203.0.113.20\n203.0.113.30\n' : '');
  const parsedVerified = parseVerifiedIps(verifiedText);
  const matchers = parsedVerified.matchers;
  const verificationMode = matchers.length > 0
    ? sample ? 'sample-verified-ip-list' : 'offline-verified-ip-list'
    : 'none';

  const logsBySite = sample ? sampleLogs() : null;
  const sitemapText = input.sitemapText ?? (sample ? SAMPLE_SITEMAP : undefined);
  const sitemapSource = input.sitemapSource ?? (sample ? 'sample' : input.sitemapText !== undefined ? 'file' : undefined);
  const observedSuccessfulUrls = new Set<string>();
  const verifiedObservedUrls = new Set<string>();
  const siteReports: Array<ReturnType<typeof serializeSite>> = [];

  for (const host of TARGET_SITES) {
    const acc = emptySiteAccumulator();
    const warnings: string[] = [];
    let source = 'missing';
    if (sample && logsBySite) {
      source = 'sample';
      for (const line of logsBySite.get(host) ?? []) {
        if (!line.trim()) continue;
        acc.lines += 1;
        const record = parseNginxLine(line);
        if (!record) {
          acc.malformedLines += 1;
          continue;
        }
        accumulate(acc, host, record, matchers, input.from, input.to);
      }
    } else {
      const files = discoverSiteFiles(host, input.logDir, input.siteFiles);
      if (files.length === 0) {
        warnings.push('log file not found');
      } else {
        source = 'logs';
        for (const filePath of files) {
          if (!existsSync(filePath)) {
            warnings.push('configured log file not found');
            continue;
          }
          try {
            await readLogLines(filePath, (line) => {
              if (!line.trim()) return;
              acc.lines += 1;
              const record = parseNginxLine(line);
              if (!record) {
                acc.malformedLines += 1;
                return;
              }
              accumulate(acc, host, record, matchers, input.from, input.to);
            });
          } catch {
            warnings.push('log file could not be read');
          }
        }
      }
    }
    for (const key of acc.uniqueSuccessfulUrls) observedSuccessfulUrls.add(key);
    for (const key of acc.verifiedSuccessfulUrls) verifiedObservedUrls.add(key);
    siteReports.push(serializeSite(host, acc, source, warnings));
  }
  const missingLogSites = siteReports.filter((site) => site.source === 'missing').map((site) => site.host);

  let sitemap = {
    provided: false,
    source: null as string | null,
    totalUrls: 0,
    observedSuccessfulUrls: 0,
    verifiedMatchedUrls: 0,
    notObservedUrls: 0,
    verifiedNotObservedUrls: 0,
    observedPercent: 0,
    verifiedObservedPercent: 0,
    missingLogSites,
  };
  const sitemapWarnings: string[] = [];
  if (sitemapText !== undefined) {
    const parsed = parseSitemapUrls(sitemapText);
    sitemapWarnings.push(...parsed.warnings);
    const keys = new Set<string>();
    for (const raw of parsed.urls) {
      try {
        keys.add(normalizeUrlKey(new URL(raw)));
      } catch {
        // parseSitemapUrls 已过滤无效 URL。
      }
    }
    let observed = 0;
    let verifiedObserved = 0;
    for (const key of keys) {
      if (observedSuccessfulUrls.has(key)) observed += 1;
      if (verifiedObservedUrls.has(key)) verifiedObserved += 1;
    }
    const total = keys.size;
    sitemap = {
      provided: true,
      source: sitemapSource ?? 'file',
      totalUrls: total,
      observedSuccessfulUrls: observed,
      verifiedMatchedUrls: verifiedObserved,
      notObservedUrls: total - observed,
      verifiedNotObservedUrls: total - verifiedObserved,
      observedPercent: total === 0 ? 0 : Math.round((observed / total) * 1000) / 10,
      verifiedObservedPercent: total === 0 ? 0 : Math.round((verifiedObserved / total) * 1000) / 10,
      missingLogSites,
    };
  }

  return {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    mode: sample ? 'sample' : 'logs',
    privacy: {
      rawIpsIncluded: false,
      queryStringsIncluded: false,
      rawLogLinesIncluded: false,
      pathsIncluded: false,
      networkCalls: false,
      note: '仅输出脱敏聚合；不输出原始 IP、查询参数、原始日志行或路径明细。',
    },
    verification: {
      mode: verificationMode,
      verifiedIpEntries: matchers.length,
      invalidEntries: parsedVerified.invalid,
      warnings: [
        ...parsedVerified.warnings,
        ...(parsedVerified.invalid > 0 ? [`ignored ${parsedVerified.invalid} invalid verified-ip entries`] : []),
      ],
      note: verificationMode === 'none'
        ? '未提供已核验 IP 清单：Baiduspider UA 命中全部计入 unverifiedUaRequests，verifiedRequests 为 0，仅凭 UA 不计为已核验。'
        : 'verifiedRequests 需同时满足 Baiduspider UA 与本地核验 IP/CIDR 清单命中；仅凭 UA 不计为已核验。',
    },
    sitemap: { ...sitemap, warnings: sitemapWarnings },
    sites: Object.fromEntries(siteReports.map((report) => [report.host, report])),
  };
}

export type CrawlReport = Awaited<ReturnType<typeof analyzeCrawlerLogs>>;

export function renderMarkdown(report: CrawlReport): string {
  const lines: string[] = [
    '# Baiduspider 访问与 sitemap 覆盖（脱敏）',
    '',
    `- 模式：${report.mode}`,
    `- 生成时间：${report.generatedAt}`,
    `- 核验模式：${report.verification.mode}（IP 条目 ${report.verification.verifiedIpEntries}）`,
    `- 核验说明：${report.verification.note}`,
    `- 隐私说明：${report.privacy.note}`,
    `- Sitemap：${report.sitemap.provided ? `总 URL ${report.sitemap.totalUrls}；UA 观察成功 ${report.sitemap.observedSuccessfulUrls} / 未观察 ${report.sitemap.notObservedUrls}（${report.sitemap.observedPercent}%）；已核验匹配 ${report.sitemap.verifiedMatchedUrls} / 未匹配 ${report.sitemap.verifiedNotObservedUrls}（${report.sitemap.verifiedObservedPercent}%）` : '未提供'}`,
    ...(report.sitemap.missingLogSites.length > 0
      ? [`- 缺日志站点（不代表零抓取）：${report.sitemap.missingLogSites.join(', ')}`]
      : []),
    '',
  ];
  for (const host of TARGET_SITES) {
    const site = report.sites[host];
    lines.push(`## ${host}`);
    lines.push('');
    if (!site) continue;
    lines.push(`- 来源：${site.source === 'missing' ? 'missing（缺日志，不代表零访问）' : site.source}；解析行 ${site.lines}，畸形行 ${site.malformedLines}`);
    if (site.warnings.length > 0) lines.push(`- 提示：${site.warnings.join('；')}`);
    lines.push(`- Baiduspider UA 命中：${site.crawler.uaDeclaredRequests}，已核验：${site.crawler.verifiedRequests}，未核验：${site.crawler.unverifiedUaRequests}`);
    lines.push(`- 成功请求(2xx GET/HEAD)：${site.crawler.successfulRequests}，UA 独立成功 URL：${site.crawler.uniqueSuccessfulUrls}，已核验独立成功 URL：${site.crawler.verifiedUniqueSuccessfulUrls}`);
    lines.push(`- 状态分布：${Object.entries(site.crawler.statusClasses).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    lines.push('');
  }
  if (report.sitemap.warnings.length > 0) {
    lines.push(`- Sitemap 提示：${report.sitemap.warnings.join('；')}`);
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function usage(): string {
  return [
    '用法：tsx scripts/analyze-search-crawler-logs.ts [选项]',
    '  --sample                 使用内置合成日志、核验 IP 与 sitemap 示例',
    '  --log-dir <目录>         扫描四站日志及轮转文件（含 .gz）',
    '  --log <host=文件路径>    显式指定站点日志文件（可重复）',
    '  --from YYYY-MM-DD        起始日期（Asia/Shanghai，含当日）',
    '  --to YYYY-MM-DD          结束日期（Asia/Shanghai，含当日）',
    '  --verified <文件>        已核验 IP/CIDR 清单（每行一个，可带 provider 前缀）',
    '  --sitemap <文件>         本地 sitemap XML（提取 <loc>）或纯 URL 清单文件',
    '  --format <json|markdown> 输出格式，默认 json',
    '  --out <文件>             写入本地脱敏报告；省略则 stdout',
    '  --help                   显示帮助',
  ].join('\n');
}

export function parseDateBoundary(value: string, endOfDay: boolean): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`日期格式应为 YYYY-MM-DD：${value}`);
  const date = new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+08:00`);
  if (Number.isNaN(date.getTime())) throw new Error(`日期无效：${value}`);
  return date;
}

function parseCli(argv: string[]) {
  const options = {
    sample: false,
    logDir: undefined as string | undefined,
    siteFiles: new Map<TargetSite, string[]>(),
    fromText: undefined as string | undefined,
    toText: undefined as string | undefined,
    verifiedPath: undefined as string | undefined,
    sitemapPath: undefined as string | undefined,
    format: 'json' as 'json' | 'markdown',
    outPath: undefined as string | undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--sample') options.sample = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (['--log-dir', '--log', '--from', '--to', '--verified', '--sitemap', '--format', '--out'].includes(arg)) {
      const value = argv[++index];
      if (!value) throw new Error(`${arg} 缺少参数`);
      if (arg === '--log-dir') options.logDir = value;
      else if (arg === '--from') options.fromText = value;
      else if (arg === '--to') options.toText = value;
      else if (arg === '--verified') options.verifiedPath = value;
      else if (arg === '--sitemap') options.sitemapPath = value;
      else if (arg === '--out') options.outPath = value;
      else if (arg === '--format') {
        if (value !== 'json' && value !== 'markdown') throw new Error('--format 仅支持 json 或 markdown');
        options.format = value;
      } else {
        const separator = value.indexOf('=');
        if (separator <= 0 || separator === value.length - 1) throw new Error('--log 格式应为 host=路径');
        const host = value.slice(0, separator);
        if (!TARGET_SITES.includes(host as TargetSite)) throw new Error(`未知站点：${host}`);
        const files = options.siteFiles.get(host as TargetSite) ?? [];
        files.push(value.slice(separator + 1));
        options.siteFiles.set(host as TargetSite, files);
      }
    } else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

function readOptionalText(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    if (filePath.endsWith('.gz')) return gunzipSync(readFileSync(filePath)).toString('utf8');
    return readFileSync(filePath, 'utf8');
  } catch {
    throw new Error(`文件无法读取：${path.basename(filePath)}`);
  }
}

async function main(): Promise<void> {
  let args;
  try {
    args = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    console.log(usage());
    return;
  }
  let from: Date | undefined;
  let to: Date | undefined;
  try {
    from = args.fromText ? parseDateBoundary(args.fromText, false) : undefined;
    to = args.toText ? parseDateBoundary(args.toText, true) : undefined;
    if (from && to && from.getTime() > to.getTime()) throw new Error('起始日期不能晚于结束日期');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
    return;
  }
  const verifiedIps = readOptionalText(args.verifiedPath);
  const sitemapText = readOptionalText(args.sitemapPath);
  const report = await analyzeCrawlerLogs({
    sample: args.sample,
    logDir: args.logDir,
    siteFiles: args.siteFiles,
    from,
    to,
    ...(verifiedIps !== undefined ? { verifiedIps } : {}),
    ...(sitemapText !== undefined ? { sitemapText, sitemapSource: 'file' } : {}),
  });
  const output = args.format === 'markdown' ? renderMarkdown(report) : `${JSON.stringify(report, null, 2)}\n`;
  if (args.outPath) writeFileSync(args.outPath, output, 'utf8');
  else process.stdout.write(output);
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const currentPath = path.resolve(fileURLToPath(import.meta.url));
if (entryPath && entryPath === currentPath) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
