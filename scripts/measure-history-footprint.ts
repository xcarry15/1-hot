/**
 * 可复核的旧/新 schema 存储与固定新增 WAL 对比。
 *
 * 只创建临时 SQLite 数据库，不读取项目 db/custom.db 或生产数据。
 * 两侧使用完全相同的 5000 篇文章 / 5000 个 Event / 1000 个 Job /
 * 5000 条 PushDelivery fixture，ANALYZE + VACUUM 后统计 dbstat 页数；
 * 再从同一基线执行固定新增 1 篇文章+Event 的事务，统计提交时 WAL 字节与帧数。
 * 新 schema 的总页数或固定新增 WAL 任一项大于旧 schema 时以非零退出。
 *
 * 用法（仓库根目录）：
 *   npm run measure:history-footprint
 *   SCALE_TMP_DIR=/tmp/opencode npm run measure:history-footprint
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(__dirname, '..');
const PRISMA_ENTRY = path.join(PROJECT_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
const PRISMA_DIR = path.join(PROJECT_ROOT, 'prisma');
const MIGRATION_NAME = '20261230120000_history_scaling_indexes';
const PAGE_SIZE = 4096;
const WAL_FRAME_OVERHEAD = 24;
const WAL_HEADER_BYTES = 32;
const WRITE_REPEATS = 3;

const SEED_SQL = `
PRAGMA foreign_keys=OFF;
BEGIN;
INSERT INTO sources (id,name,type,url,parserConfig,enabled,publicEnabled,status,consecutiveFailures,createdAt,updatedAt)
VALUES ('s1','源','html','https://example.com','{}',1,1,'normal',0,1,1);
WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < 4999)
INSERT INTO articles (id,sourceId,url,title,rawContent,cleanContent,articleBody,contentHash,eventId,clusterStatus,clusteredAt,eventSubjects,eventAction,eventObject,eventKey,eventKeyConfidence,fetchStatus,relevance,summary,brand,category,keyPoints,score,keywordMatched,eventScore,contentScore,rawScore,adProbability,aiConfidence,isAd,aiModel,aiProvider,aiStatus,promptVersion,aiSnapshot,manualOverrides,publicOverride,publicStatus,publicPublishedAt,publicContentUpdatedAt,publishedAt,createdAt,updatedAt,fetchRetryCount,clusterRetryCount,technicalIgnoredStages)
SELECT printf('h-a-%05d',x),'s1','https://example.com/'||x,'历史标题'||x,'<article>历史正文'||x||'</article>','历史正文'||x,'<article>历史正文'||x||'</article>','hash-'||x,NULL,'clustered',1000000,'["主体"]','发布','事项'||x,'key-'||x,90,'fetched',80,'摘要'||x,'品牌'||(x%50),'零售','["要点"]',CASE WHEN x%5=0 THEN 20 ELSE 90 END,0,80,80,80,0,80,0,'m','p','done','v25','{}','[]','auto',CASE WHEN x%5=0 THEN 'unpublished' ELSE 'published' END,1000000,1000000,1000000,1000000,1000000,0,0,'' FROM seq;
WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < 4999)
INSERT INTO events (id,status,clusterReviewStatus,representativeArticleId,firstSeenAt,lastSeenAt,articleCount,publicStatus,publicPublishedAt,publicDateKey,publicSortAt,pushedAt,createdAt,updatedAt)
SELECT printf('h-e-%05d',x),'active','confirmed',printf('h-a-%05d',x),1000000,1000000,1,CASE WHEN x%5=0 THEN 'unpublished' ELSE 'published' END,CASE WHEN x%5=0 THEN NULL ELSE 1000000 END,CASE WHEN x%5=0 THEN '' ELSE '2026-12-01' END,CASE WHEN x%5=0 THEN NULL ELSE 1000000 END,CASE WHEN x%5=0 THEN NULL ELSE 1000000 END,1000000,1000000 FROM seq;
UPDATE articles SET eventId=(SELECT id FROM events WHERE representativeArticleId=articles.id) WHERE id LIKE 'h-a-%';
WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < 999)
INSERT INTO jobs (id,type,status,payload,result,currentItemLabel,leaseOwner,idempotencyKey,createdAt,updatedAt,completedAt)
SELECT printf('j-%05d',x),'full','succeeded','{}','{}','','','crawl:hist-'||x,1000000,1000000,1000000 FROM seq;
INSERT INTO push_targets (id,name,urlHash,createdAt,updatedAt) VALUES ('t1','目标','target-hash',1,1);
WITH RECURSIVE seq(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM seq WHERE x < 4999)
INSERT INTO push_deliveries (id,eventId,targetId,mode,status,attempt,contentVersion,idempotencyKey,lastError,leaseOwner,createdAt,updatedAt,sentAt,completedAt)
SELECT printf('d-%05d',x),printf('h-e-%05d',x),'t1','normal','succeeded',1,'v','ik-'||x,'','',1000000,1000000,1000000,1000000 FROM seq;
COMMIT;
ANALYZE;
VACUUM;
`;

const FIXED_NEW_WRITE_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA wal_checkpoint(TRUNCATE);
PRAGMA wal_autocheckpoint=0;
BEGIN IMMEDIATE;
INSERT INTO articles (id,sourceId,url,title,rawContent,cleanContent,articleBody,contentHash,clusterStatus,eventSubjects,eventAction,eventObject,eventKey,eventKeyConfidence,fetchStatus,relevance,summary,brand,category,keyPoints,score,keywordMatched,eventScore,contentScore,rawScore,adProbability,aiConfidence,isAd,aiModel,aiProvider,aiStatus,promptVersion,aiSnapshot,manualOverrides,publicOverride,publicStatus,publicPublishedAt,publicContentUpdatedAt,publishedAt,createdAt,updatedAt,fetchRetryCount,clusterRetryCount,technicalIgnoredStages)
VALUES ('new-a','s1','https://example.com/new','新增文章','<article>新增正文</article>','新增正文','<article>新增正文</article>','new-hash','pending','["主体"]','发布','事项','key-new',90,'fetched',85,'新增摘要','新品牌','零售','["要点"]',85,0,80,80,85,0,85,0,'m','p','done','v25','{}','[]','auto','published',2000000,2000000,2000000,2000000,2000000,0,0,'');
INSERT INTO events (id,status,clusterReviewStatus,representativeArticleId,firstSeenAt,lastSeenAt,articleCount,publicStatus,publicPublishedAt,publicDateKey,publicSortAt,pushedAt,createdAt,updatedAt)
VALUES ('new-e','active','confirmed','new-a',2000000,2000000,1,'published',2000000,'2026-12-30',2000000,NULL,2000000,2000000);
UPDATE articles SET eventId='new-e',clusterStatus='clustered',clusteredAt=2000000,publicStatus='published',publicPublishedAt=2000000,publicContentUpdatedAt=2000000 WHERE id='new-a';
COMMIT;
`;

type FootprintStats = {
  totalPages: number;
  totalBytes: number;
  indexCount: number;
  indexPages: number;
};

type WalStats = {
  walBytes: number;
  walFrames: number;
};

function run(command: string, args: string[], options: {
  input?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
} = {}): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? PROJECT_ROOT,
    env: options.env ?? process.env,
    input: options.input,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  }
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

function sqlite(dbPath: string, sql: string): string {
  return run('sqlite3', [dbPath], { input: sql }).trim();
}

function createOldPrismaDir(tempDir: string): string {
  const oldPrismaDir = path.join(tempDir, 'prisma-old');
  cpSync(PRISMA_DIR, oldPrismaDir, { recursive: true });
  const oldMigrationsDir = path.join(oldPrismaDir, 'migrations');
  const migrationNames = readdirSync(oldMigrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (!migrationNames.includes(MIGRATION_NAME)) {
    throw new Error(`未找到待对比 migration：${MIGRATION_NAME}`);
  }
  rmSync(path.join(oldMigrationsDir, MIGRATION_NAME), { recursive: true, force: true });
  return oldPrismaDir;
}

function prepareBaseDb(tempDir: string, name: 'old' | 'new', oldPrismaDir: string): string {
  const dbPath = path.join(tempDir, `${name}.db`);
  writeFileSync(dbPath, '');
  const databaseUrl = `file:${dbPath}`;
  const prismaArgs = ['migrate', 'deploy'];
  if (name === 'old') prismaArgs.push('--schema', path.join(oldPrismaDir, 'schema.prisma'));
  run(process.execPath, [PRISMA_ENTRY, ...prismaArgs], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
  });
  // 用 Prisma 执行 seed 的 ANALYZE/VACUUM 前先确认 seed 可完整执行；sqlite3 直接执行确定性 SQL。
  sqlite(dbPath, SEED_SQL);
  return dbPath;
}

function readFootprint(dbPath: string): FootprintStats {
  const output = sqlite(dbPath, `
    SELECT 'total_pages', COALESCE(SUM(pgsize), 0) / ${PAGE_SIZE} FROM dbstat;
    SELECT 'index_count', COUNT(DISTINCT name) FROM dbstat WHERE name IN (
      SELECT name FROM sqlite_master WHERE type = 'index'
    );
    SELECT 'index_pages', COALESCE(SUM(pgsize), 0) / ${PAGE_SIZE} FROM dbstat WHERE name IN (
      SELECT name FROM sqlite_master WHERE type = 'index'
    );
  `);
  const values = new Map<string, number>();
  for (const line of output.split(/\r?\n/)) {
    const [key, value] = line.split('|');
    if (key && value) values.set(key, Number(value));
  }
  const totalPages = values.get('total_pages') ?? 0;
  return {
    totalPages,
    totalBytes: totalPages * PAGE_SIZE,
    indexCount: values.get('index_count') ?? 0,
    indexPages: values.get('index_pages') ?? 0,
  };
}

function measureWalOnce(baseDbPath: string, tempDir: string, label: string): WalStats {
  const dbPath = path.join(tempDir, `${label}.db`);
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  cpSync(baseDbPath, dbPath);
  const walPath = `${dbPath}-wal`;
  // 在 sqlite3 连接关闭并触发自动 checkpoint 之前读取 WAL 文件大小。
  const shellSafeWalPath = walPath.replace(/'/g, `'\\''`);
  const input = `${FIXED_NEW_WRITE_SQL}\n.shell stat -c 'WALBYTES %s' '${shellSafeWalPath}'\n`;
  const output = run('sqlite3', [dbPath], { input });
  const match = output.match(/WALBYTES (\d+)/);
  if (!match) throw new Error(`无法读取 WAL 尺寸：${label}\n${output}`);
  const walBytes = Number(match[1]);
  const frames = walBytes <= WAL_HEADER_BYTES
    ? 0
    : Math.floor((walBytes - WAL_HEADER_BYTES) / (WAL_FRAME_OVERHEAD + PAGE_SIZE));
  const payloadBytes = WAL_HEADER_BYTES + frames * (WAL_FRAME_OVERHEAD + PAGE_SIZE);
  if (payloadBytes !== walBytes) {
    throw new Error(`WAL 尺寸不符合 4096 页帧结构：${label} bytes=${walBytes} frames=${frames}`);
  }
  return { walBytes, walFrames: frames };
}

function measureWal(baseDbPath: string, tempDir: string, side: 'old' | 'new'): WalStats {
  const runs = Array.from({ length: WRITE_REPEATS }, (_, index) =>
    measureWalOnce(baseDbPath, tempDir, `${side}-write-${index + 1}`));
  const first = runs[0];
  if (runs.some((run) => run.walBytes !== first.walBytes || run.walFrames !== first.walFrames)) {
    throw new Error(`${side} 固定新增 WAL 结果不稳定：${JSON.stringify(runs)}`);
  }
  return first;
}

function main(): void {
  const baseTmp = process.env.SCALE_TMP_DIR
    ? path.resolve(process.env.SCALE_TMP_DIR)
    : (existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir());
  const tempDir = mkdtempSync(path.join(baseTmp, 'hot-history-footprint-'));
  try {
    const oldPrismaDir = createOldPrismaDir(tempDir);
    const oldDbPath = prepareBaseDb(tempDir, 'old', oldPrismaDir);
    const newDbPath = prepareBaseDb(tempDir, 'new', oldPrismaDir);

    const oldFootprint = readFootprint(oldDbPath);
    const newFootprint = readFootprint(newDbPath);
    const oldWal = measureWal(oldDbPath, tempDir, 'old');
    const newWal = measureWal(newDbPath, tempDir, 'new');

    const rows = [
      ['全部 dbstat 页', oldFootprint.totalPages, newFootprint.totalPages, 'pages'],
      ['总字节（4096 页）', oldFootprint.totalBytes, newFootprint.totalBytes, 'bytes'],
      ['索引数量', oldFootprint.indexCount, newFootprint.indexCount, 'indexes'],
      ['索引总页', oldFootprint.indexPages, newFootprint.indexPages, 'pages'],
      ['固定新增 1 篇 WAL 字节', oldWal.walBytes, newWal.walBytes, 'bytes'],
      ['固定新增 1 篇 WAL 帧', oldWal.walFrames, newWal.walFrames, 'frames'],
    ] as const;
    const kb = (bytes: number) => `${(bytes / 1024).toFixed(0)} KB`;
    const fmt = (value: number, unit: string) => unit === 'bytes' ? kb(value) : String(value);
    console.log('旧/新 schema 存储与固定新增 WAL 对比（相同 5000 篇 fixture，ANALYZE + VACUUM）');
    console.log('指标 | 旧 schema | 新 schema | 差值');
    for (const [name, oldValue, newValue, unit] of rows) {
      const delta = newValue - oldValue;
      const deltaText = unit === 'bytes'
        ? `${delta >= 0 ? '+' : ''}${kb(delta)}`
        : `${delta >= 0 ? '+' : ''}${delta}`;
      console.log(`${name} | ${fmt(oldValue, unit)} | ${fmt(newValue, unit)} | ${deltaText}`);
    }
    const regression = newFootprint.totalPages > oldFootprint.totalPages || newWal.walBytes > oldWal.walBytes;
    if (regression) {
      console.error('存储资源检查未通过：新 schema 总页数或固定新增 WAL 超过旧 schema。');
      process.exitCode = 1;
    } else {
      console.log('存储资源检查通过：新 schema 总页数与固定新增 WAL 均未增加。');
    }
  } finally {
    if (!process.argv.includes('--keep')) rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
