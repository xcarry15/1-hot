import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();

function isIgnored(target: string): boolean {
  const result = spawnSync('git', ['check-ignore', '--no-index', '-q', '--', target], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  expect(result.error, 'git 不可用').toBeUndefined();
  return result.status === 0;
}

describe('repository hygiene boundaries', () => {
  it('环境变量、数据库、导出、部署包与备份不被提交', () => {
    for (const target of [
      '.env',
      '.env.local',
      'db/custom.db',
      'db/custom.db-wal',
      'db/exports/articles.xlsx',
      'bat/deploy.zip',
      '.release-revision',
      '.release-id',
      '备份/backup.tar.gz',
    ]) {
      expect(isIgnored(target), `${target} 应被 .gitignore 忽略`).toBe(true);
    }
    expect(isIgnored('.env.example'), '.env.example 应保留为可提交模板').toBe(false);

    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    expect(tracked).not.toContain('.env');
    expect(tracked.filter((file) => /^\.env(?:\.|$)/.test(file))).toEqual(['.env.example']);
    expect(tracked.some((file) => /^db\/.*\.db(?:-(?:wal|shm|journal))?$/.test(file))).toBe(false);
    expect(tracked.some((file) => file.startsWith('db/exports/'))).toBe(false);
    expect(tracked.some((file) => /^bat\/.*\.zip$/.test(file))).toBe(false);
    expect(tracked).not.toContain('.release-revision');
    expect(tracked).not.toContain('.release-id');
  });
});
