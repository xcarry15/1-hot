import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import packageInfo from '../package.json';
import { readAppReleaseLabel } from '@/lib/app-release';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hot2-release-label-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('app release label', () => {
  it('优先使用部署标识，并在两次发布间更新', async () => {
    const dir = await createTempDir();
    await writeFile(path.join(dir, '.release-id'), 'release-alpha\n');
    await expect(readAppReleaseLabel(dir)).resolves.toBe('release-alpha');

    await writeFile(path.join(dir, '.release-id'), 'release-beta\n');
    await expect(readAppReleaseLabel(dir)).resolves.toBe('release-beta');
  });

  it('无部署标识时兼容构建 revision 标记', async () => {
    const dir = await createTempDir();
    const revision = '0123456789abcdef0123456789abcdef01234567';
    await writeFile(path.join(dir, '.release-revision'), `${revision}\n`);
    await expect(readAppReleaseLabel(dir)).resolves.toBe(revision);
  });

  it('无发布标记或标记无效时回退到 package.json 版本', async () => {
    const dir = await createTempDir();
    await expect(readAppReleaseLabel(dir)).resolves.toBe(`v${packageInfo.version}`);

    await writeFile(path.join(dir, '.release-id'), 'not a valid id\n');
    await expect(readAppReleaseLabel(dir)).resolves.toBe(`v${packageInfo.version}`);
  });
});
