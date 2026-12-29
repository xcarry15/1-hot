import { readFile } from 'node:fs/promises'
import path from 'node:path'
import packageInfo from '../../package.json'

const RELEASE_ID_PATTERN = /^[A-Za-z0-9._-]+$/
const GIT_REVISION_PATTERN = /^[0-9a-f]{40}$/i

async function readMarker(rootDir: string, fileName: string): Promise<string | null> {
  try {
    const value = (await readFile(path.join(rootDir, fileName), 'utf8')).trim()
    return value || null
  } catch {
    return null
  }
}

/** 优先显示部署写入的发布标识；无发布标记时回退到 package.json 版本。 */
export async function readAppReleaseLabel(rootDir = process.cwd()): Promise<string> {
  const releaseId = await readMarker(rootDir, '.release-id')
  if (releaseId && RELEASE_ID_PATTERN.test(releaseId)) return releaseId
  const revision = await readMarker(rootDir, '.release-revision')
  if (revision && GIT_REVISION_PATTERN.test(revision)) return revision
  return `v${packageInfo.version}`
}
