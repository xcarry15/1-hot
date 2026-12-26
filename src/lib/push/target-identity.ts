import { createHash } from 'node:crypto';

/** 与历史 16 位截断哈希分离，同时兼容已存在目标的旧 hash。 */
export const PUSH_TARGET_HASH_DOMAIN = 'feishu-webhook:v1:';

export function computePushTargetHash(url: string): string {
  return createHash('sha256').update(`${PUSH_TARGET_HASH_DOMAIN}${url.trim()}`).digest('hex');
}

export function computeLegacyPushTargetHash(url: string): string {
  return createHash('sha256').update(url.trim()).digest('hex').slice(0, 16);
}
