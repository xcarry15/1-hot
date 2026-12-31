import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeCrawlerLogs,
  parseDateBoundary,
  parseNginxLine,
  parseSitemapUrls,
  parseVerifiedIps,
  renderMarkdown,
} from '../scripts/analyze-search-crawler-logs';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hot-seo-log-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function logLine(ip: string, request: string, status: number, ua: string, time = '10/Oct/2026:10:00:00 +0800'): string {
  return `${ip} - - [${time}] "${request}" ${status} 1234 "-" "${ua}"`;
}

const BAIDU = 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)';
const GOOGLE = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

describe('Baiduspider 离线日志分析脚本', () => {
  it('解析 Nginx 组合日志时间与目标，畸形行返回 null', () => {
    const parsed = parseNginxLine(logLine('203.0.113.20', 'GET /news/abc?token=secret HTTP/1.1', 200, BAIDU));
    expect(parsed?.time.toISOString()).toBe('2026-10-10T02:00:00.000Z');
    expect(parsed).toMatchObject({ method: 'GET', target: '/news/abc?token=secret', status: 200 });
    expect(parseNginxLine('not a log line')).toBeNull();
    expect(parseNginxLine('203.0.113.20 - - [10/Oct/2026:10:00:00 +0800] "BAD" 200 1 "-" "-"')).toBeNull();
    expect(() => parseDateBoundary('2026-13-01', false)).toThrow();
    expect(parseDateBoundary('2026-10-01', false).toISOString()).toBe('2026-09-30T16:00:00.000Z');
    expect(parseDateBoundary('2026-10-31', true).toISOString()).toBe('2026-10-31T15:59:59.999Z');
  });

  it('解析已核验 IP/CIDR 清单与 sitemap XML/URL 清单', () => {
    const parsed = parseVerifiedIps('# comment\n203.0.113.20\nbaiduspider 203.0.113.0/24\nbad-ip\n');
    expect(parsed.matchers).toHaveLength(2);
    expect(parsed.invalid).toBe(1);
    expect(parseVerifiedIps('["203.0.113.20"]').matchers).toHaveLength(1);
    expect(parseVerifiedIps('{bad json').warnings).toContain('verified-ip JSON could not be parsed');

    const xml = parseSitemapUrls('<urlset><url><loc>https://hot.kfxz.cn/news?a=1&amp;b=2</loc></url><url><loc>https://hot.kfxz.cn/tools</loc></url></urlset>');
    expect(xml.urls).toEqual(['https://hot.kfxz.cn/news?a=1&b=2', 'https://hot.kfxz.cn/tools']);
    const list = parseSitemapUrls('# list\nhttps://hot.kfxz.cn/\nnot-a-url\nftp://example.test/a');
    expect(list.urls).toEqual(['https://hot.kfxz.cn/']);
    expect(list.warnings).toHaveLength(2);
  });

  it('样本模式聚焦 Baiduspider，区分 UA 命中与已核验 IP，并统计 sitemap 未观察到 URL', async () => {
    const report = await analyzeCrawlerLogs({ sample: true });
    expect(Object.keys(report.sites)).toEqual(['hot.kfxz.cn', 'poi.kfxz.cn', 'xzq.kfxz.cn', 'lat.kfxz.cn']);
    expect(report.verification.mode).toBe('sample-verified-ip-list');
    expect(report.verification.verifiedIpEntries).toBe(2);

    const hot = report.sites['hot.kfxz.cn'];
    expect(hot).toMatchObject({ source: 'sample', lines: 6, malformedLines: 1 });
    expect(hot.crawler).toMatchObject({
      name: 'Baiduspider',
      uaDeclaredRequests: 4,
      verifiedRequests: 3,
      unverifiedUaRequests: 1,
      successfulRequests: 3,
      uniqueSuccessfulUrls: 3,
      verifiedUniqueSuccessfulUrls: 2,
    });
    expect(hot.crawler.statusClasses).toMatchObject({ '2xx': 3, '4xx': 1 });
    expect(report.sites['poi.kfxz.cn'].crawler).toMatchObject({ uaDeclaredRequests: 1, verifiedRequests: 1, uniqueSuccessfulUrls: 1, verifiedUniqueSuccessfulUrls: 1 });
    expect(report.sites['lat.kfxz.cn'].crawler.uaDeclaredRequests).toBe(0);

    expect(report.sitemap).toMatchObject({
      provided: true,
      source: 'sample',
      totalUrls: 3,
      observedSuccessfulUrls: 1,
      verifiedMatchedUrls: 1,
      notObservedUrls: 2,
      verifiedNotObservedUrls: 2,
      observedPercent: 33.3,
      verifiedObservedPercent: 33.3,
      missingLogSites: [],
    });
    const serialized = JSON.stringify(report);
    for (const secret of ['203.0.113.20', '198.51.100.77', 'token', 'secret', '/news/unverified-article', '/poi', 'not a valid access log line']) {
      expect(serialized, `输出不应包含敏感内容 ${secret}`).not.toContain(secret);
    }
    const markdown = renderMarkdown(report);
    expect(markdown).toContain('Baiduspider UA 命中：4，已核验：3，未核验：1');
    expect(markdown).toContain('已核验独立成功 URL：2');
    expect(markdown).not.toContain('203.0.113.20');
  });

  it('未提供核验清单时 verified 为 0，仅 UA 不计为已核验且不混入已核验 sitemap 覆盖', async () => {
    const report = await analyzeCrawlerLogs({ sample: true, verifiedIps: '' });
    expect(report.verification.mode).toBe('none');
    expect(report.sites['hot.kfxz.cn'].crawler.verifiedRequests).toBe(0);
    expect(report.sites['hot.kfxz.cn'].crawler.verifiedUniqueSuccessfulUrls).toBe(0);
    expect(report.sites['hot.kfxz.cn'].crawler.unverifiedUaRequests).toBe(4);
    expect(report.sites['hot.kfxz.cn'].crawler.uniqueSuccessfulUrls).toBe(3);
    expect(report.sitemap.observedSuccessfulUrls).toBe(1);
    expect(report.sitemap.verifiedMatchedUrls).toBe(0);
    expect(report.sitemap.verifiedNotObservedUrls).toBe(3);
    expect(report.sitemap.verifiedObservedPercent).toBe(0);
    expect(report.verification.note).toContain('不计为已核验');
  });

  it('未核验 UA 命中 sitemap URL 不计入已核验匹配', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'hot.kfxz.cn.log');
    writeFileSync(file, `${logLine('198.51.100.77', 'GET /tools HTTP/1.1', 200, BAIDU)}\n`);
    const report = await analyzeCrawlerLogs({
      siteFiles: new Map([['hot.kfxz.cn', [file]]]),
      verifiedIps: '203.0.113.20',
      sitemapText: '<urlset><url><loc>https://hot.kfxz.cn/tools</loc></url></urlset>',
      sitemapSource: 'file',
    });
    expect(report.sites['hot.kfxz.cn'].crawler).toMatchObject({
      uaDeclaredRequests: 1,
      verifiedRequests: 0,
      unverifiedUaRequests: 1,
      uniqueSuccessfulUrls: 1,
      verifiedUniqueSuccessfulUrls: 0,
    });
    expect(report.sitemap).toMatchObject({
      totalUrls: 1,
      observedSuccessfulUrls: 1,
      notObservedUrls: 0,
      verifiedMatchedUrls: 0,
      verifiedNotObservedUrls: 1,
      verifiedObservedPercent: 0,
    });
  });

  it('支持 .gz 轮转日志、日期区间过滤、CIDR 核验与 sitemap 覆盖对照', async () => {
    const dir = tempDir();
    const inRange = logLine('203.0.113.20', 'GET /news HTTP/1.1', 200, BAIDU, '10/Oct/2026:10:00:00 +0800');
    const outside = logLine('203.0.113.20', 'GET /old HTTP/1.1', 200, BAIDU, '01/Sep/2026:10:00:00 +0800');
    const unverified = logLine('198.51.100.77', 'GET /tools?key=secret HTTP/1.1', 200, BAIDU, '11/Oct/2026:08:30:00 +0800');
    const google = logLine('203.0.113.20', 'GET /from-google HTTP/1.1', 200, GOOGLE, '11/Oct/2026:08:31:00 +0800');
    writeFileSync(path.join(dir, 'hot.kfxz.cn.log'), `${outside}\n${inRange}\nmalformed\n`);
    writeFileSync(path.join(dir, 'hot.kfxz.cn.log.1.gz'), gzipSync(`${unverified}\n${google}\n`));
    writeFileSync(path.join(dir, 'poi.kfxz.cn.access.log.gz'), gzipSync(`${logLine('203.0.113.21', 'GET /poi HTTP/1.1', 304, BAIDU, '12/Oct/2026:09:00:00 +0800')}\n`));
    writeFileSync(path.join(dir, 'sitemap.xml'), `<urlset>
      <url><loc>https://hot.kfxz.cn/news/</loc></url>
      <url><loc>https://hot.kfxz.cn/news</loc></url>
      <url><loc>https://poi.kfxz.cn/poi</loc></url>
      <url><loc>https://hot.kfxz.cn/missing</loc></url>
    </urlset>`);

    const report = await analyzeCrawlerLogs({
      logDir: dir,
      from: parseDateBoundary('2026-10-01', false),
      to: parseDateBoundary('2026-10-31', true),
      verifiedIps: '203.0.113.0/24',
      sitemapText: readFileSync(path.join(dir, 'sitemap.xml'), 'utf8'),
      sitemapSource: 'file',
    });
    expect(report.sites['hot.kfxz.cn'].lines).toBe(5);
    expect(report.sites['hot.kfxz.cn'].malformedLines).toBe(1);
    expect(report.sites['hot.kfxz.cn'].crawler).toMatchObject({
      uaDeclaredRequests: 2,
      verifiedRequests: 1,
      unverifiedUaRequests: 1,
      successfulRequests: 2,
      uniqueSuccessfulUrls: 2,
      verifiedUniqueSuccessfulUrls: 1,
    });
    expect(report.sites['poi.kfxz.cn'].crawler).toMatchObject({ uaDeclaredRequests: 1, verifiedRequests: 1, successfulRequests: 0 });
    expect(report.sites['poi.kfxz.cn'].crawler.statusClasses['3xx']).toBe(1);
    expect(report.sitemap).toMatchObject({
      totalUrls: 3,
      observedSuccessfulUrls: 1,
      verifiedMatchedUrls: 1,
      notObservedUrls: 2,
      verifiedNotObservedUrls: 2,
    });
    expect(report.sites['xzq.kfxz.cn'].warnings).toContain('log file not found');
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('198.51.100.77');
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('/missing');
    expect(serialized).not.toContain('/old');
  });

  it('无日志、缺失文件与零命中日志可区分并返回稳定结果', async () => {
    const missing = await analyzeCrawlerLogs({
      logDir: tempDir(),
      sitemapText: '<urlset><url><loc>https://hot.kfxz.cn/</loc></url></urlset>',
    });
    expect(Object.keys(missing.sites)).toHaveLength(4);
    for (const site of Object.values(missing.sites)) {
      expect(site.source).toBe('missing');
      expect(site.warnings).toContain('log file not found');
      expect(site.crawler.uaDeclaredRequests).toBe(0);
    }
    expect(missing.sitemap.provided).toBe(true);
    expect(missing.sitemap.missingLogSites).toEqual(['hot.kfxz.cn', 'poi.kfxz.cn', 'xzq.kfxz.cn', 'lat.kfxz.cn']);
    expect(missing.verification.mode).toBe('none');
    expect(renderMarkdown(missing)).toContain('缺日志');

    const zeroDir = tempDir();
    const zeroFile = path.join(zeroDir, 'hot.kfxz.cn.log');
    writeFileSync(zeroFile, `${logLine('203.0.113.20', 'GET / HTTP/1.1', 200, GOOGLE)}\n`);
    const zero = await analyzeCrawlerLogs({
      siteFiles: new Map([['hot.kfxz.cn', [zeroFile]]]),
    });
    expect(zero.sites['hot.kfxz.cn'].source).toBe('logs');
    expect(zero.sites['hot.kfxz.cn'].warnings).toEqual([]);
    expect(zero.sites['hot.kfxz.cn'].lines).toBe(1);
    expect(zero.sites['hot.kfxz.cn'].crawler.uaDeclaredRequests).toBe(0);
    expect(zero.sitemap.missingLogSites).not.toContain('hot.kfxz.cn');
    expect(zero.sitemap.missingLogSites).toContain('poi.kfxz.cn');
  });

  it('CLI 支持样本 JSON/Markdown 输出、日期/参数错误处理', () => {
    const tsx = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const script = path.join(process.cwd(), 'scripts', 'analyze-search-crawler-logs.ts');
    const dir = tempDir();
    const out = path.join(dir, 'report.json');
    execFileSync(process.execPath, [tsx, script, '--sample', '--format', 'json', '--out', out], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000,
    });
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      mode: string;
      sites: Record<string, { crawler: { verifiedRequests: number; verifiedUniqueSuccessfulUrls: number } }>;
      sitemap: { notObservedUrls: number; verifiedMatchedUrls: number };
    };
    expect(report.mode).toBe('sample');
    expect(report.sites['hot.kfxz.cn'].crawler.verifiedRequests).toBe(3);
    expect(report.sites['hot.kfxz.cn'].crawler.verifiedUniqueSuccessfulUrls).toBe(2);
    expect(report.sitemap.notObservedUrls).toBe(2);
    expect(report.sitemap.verifiedMatchedUrls).toBe(1);

    const markdown = execFileSync(process.execPath, [tsx, script, '--sample', '--format', 'markdown'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(markdown).toContain('# Baiduspider 访问与 sitemap 覆盖（脱敏）');

    for (const args of [['--unknown-flag'], ['--from', '2026-13-01'], ['--from', '2026-10-02', '--to', '2026-10-01']]) {
      const bad = spawnSync(process.execPath, [tsx, script, ...args], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(bad.status).toBe(2);
    }
  }, 30_000);
});
