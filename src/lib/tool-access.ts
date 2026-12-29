import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_PREFIX = 'scrypt-v1';
const TOKEN_CONTEXT = 'hot2-tool-access-v1';
const fallbackTokenSecret = randomBytes(32).toString('base64url');

export const TOOL_ACCESS_REMEMBER_MS = 7 * 24 * 60 * 60 * 1000;

function tokenSecret(): string {
  return process.env.TOOL_ACCESS_SECRET?.trim()
    || process.env.SESSION_SECRET?.trim()
    || process.env.API_TOKEN?.trim()
    || fallbackTokenSecret;
}

/** 签名密钥绑定当前密码哈希（不进入载荷），同 ID/版本换哈希也无法复用旧凭证。 */
function tokenSigningKey(toolId: string, passwordHash: string): Buffer {
  return createHmac('sha256', tokenSecret())
    .update(`${TOKEN_CONTEXT}:key:${toolId}\u0000${passwordHash}`)
    .digest();
}

function signTokenPayload(payload: string, toolId: string, passwordHash: string): string {
  return createHmac('sha256', tokenSigningKey(toolId, passwordHash))
    .update(`${TOKEN_CONTEXT}:${payload}`)
    .digest('base64url');
}

function safeEqualText(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

/** 生成带随机盐的 scrypt 哈希；只保存结果，不保存或回传明文密码。 */
export async function hashToolAccessPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, SCRYPT_KEY_LENGTH) as Buffer;
  return `${SCRYPT_PREFIX}$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export async function verifyToolAccessPassword(password: string, storedHash: string): Promise<boolean> {
  try {
    const [prefix, saltText, hashText, ...rest] = storedHash.split('$');
    if (prefix !== SCRYPT_PREFIX || !saltText || !hashText || rest.length > 0) return false;
    const salt = Buffer.from(saltText, 'base64url');
    const expected = Buffer.from(hashText, 'base64url');
    if (salt.length < 8 || expected.length < 16) return false;
    const derived = await scryptAsync(password, salt, expected.length) as Buffer;
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function issueToolAccessToken(
  toolId: string,
  passwordVersion: number,
  passwordHash: string,
  now = Date.now(),
): { token: string; expiresAt: number } {
  const expiresAt = now + TOOL_ACCESS_REMEMBER_MS;
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    toolId,
    ver: passwordVersion,
    exp: expiresAt,
  })).toString('base64url');
  return { token: `${payload}.${signTokenPayload(payload, toolId, passwordHash)}`, expiresAt };
}

export function verifyToolAccessToken(
  token: string,
  toolId: string,
  passwordVersion: number,
  passwordHash: string,
  now = Date.now(),
): boolean {
  try {
    const separator = token.indexOf('.');
    if (separator <= 0 || separator !== token.lastIndexOf('.')) return false;
    const payload = token.slice(0, separator);
    const signature = token.slice(separator + 1);
    if (!safeEqualText(signature, signTokenPayload(payload, toolId, passwordHash))) return false;
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return false;
    const data = parsed as { v?: unknown; toolId?: unknown; ver?: unknown; exp?: unknown };
    return data.v === 1
      && data.toolId === toolId
      && data.ver === passwordVersion
      && typeof data.exp === 'number'
      && Number.isFinite(data.exp)
      && data.exp > now
      && data.exp <= now + TOOL_ACCESS_REMEMBER_MS + 60_000;
  } catch {
    return false;
  }
}
