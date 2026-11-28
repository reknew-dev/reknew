import { canonicalJson } from '../runtime/cache/canonical-json';
import type {
  CreateRevisionTokenOptions,
  VerifyRevisionTokenOptions,
  VerifyRevisionTokenResult,
} from '../types';

function toBase64Url(str: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf8').toString('base64url');
  }
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(base64: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(base64, 'base64url').toString('utf8');
  }
  const base64Standard = base64.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (base64Standard.length % 4)) % 4;
  const padded = padLength === 0 ? base64Standard : base64Standard + '='.repeat(padLength);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

async function computeHmacSha256(secret: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  const bytes = new Uint8Array(signature);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b !== undefined) {
      hex += b.toString(16).padStart(2, '0');
    }
  }
  return hex;
}

export async function createRevisionToken(options: CreateRevisionTokenOptions): Promise<string> {
  if (!options.secret || typeof options.secret !== 'string') {
    throw new Error('Revision token secret must be a non-empty string.');
  }
  const expireAt = Math.floor(options.expireAt ?? Date.now() + 15_000);
  const userScope = options.userScope ?? 'guest';
  if (typeof userScope !== 'string' || userScope.length === 0) {
    throw new Error('Revision token userScope must be a non-empty string.');
  }
  const encodedUserScope = toBase64Url(userScope);
  const encodedTags = toBase64Url(canonicalJson(options.invalidatedTags));
  const payload = `${expireAt}.${encodedUserScope}.${encodedTags}`;
  const signature = await computeHmacSha256(options.secret, payload);
  return `${payload}.${signature}`;
}

export async function verifyRevisionToken(
  options: VerifyRevisionTokenOptions,
): Promise<VerifyRevisionTokenResult> {
  if (!options.token || typeof options.token !== 'string') {
    return { valid: false, reason: 'invalid_format' };
  }

  const parts = options.token.split('.');
  if (parts.length !== 4) {
    return { valid: false, reason: 'invalid_format' };
  }

  const expireAtStr = parts[0];
  const userScopeHash = parts[1];
  const encodedTags = parts[2];
  const signature = parts[3];

  if (!expireAtStr || !userScopeHash || !encodedTags || !signature) {
    return { valid: false, reason: 'invalid_format' };
  }

  if (!/^\d+$/.test(expireAtStr)) {
    return { valid: false, reason: 'invalid_format' };
  }
  const expireAt = Number(expireAtStr);
  if (!Number.isFinite(expireAt)) {
    return { valid: false, reason: 'invalid_format' };
  }

  const payload = `${expireAtStr}.${userScopeHash}.${encodedTags}`;
  let matched = false;
  for (const secret of options.secrets) {
    try {
      const expectedSig = await computeHmacSha256(secret, payload);
      if (timingSafeEqual(expectedSig, signature)) {
        matched = true;
        break;
      }
    } catch {}
  }

  if (!matched) {
    return { valid: false, expireAt, reason: 'invalid_signature' };
  }

  const now = options.now ?? Date.now();
  if (expireAt <= now) {
    return { valid: false, expireAt, reason: 'expired' };
  }

  let tags: string[] = [];
  try {
    const parsed = JSON.parse(fromBase64Url(encodedTags));
    if (!Array.isArray(parsed)) {
      return { valid: false, reason: 'invalid_format' };
    }
    tags = parsed;
  } catch {
    return { valid: false, reason: 'invalid_format' };
  }

  let decodedUserScope: string;
  try {
    decodedUserScope = fromBase64Url(userScopeHash);
  } catch {
    return { valid: false, reason: 'invalid_format' };
  }

  if (options.expectedUserScope !== undefined && decodedUserScope !== options.expectedUserScope) {
    return { valid: false, expireAt, tags, reason: 'mismatched_scope' };
  }

  if (options.loaderTags !== undefined) {
    const hasIntersection = tags.some((t) => options.loaderTags?.includes(t));
    if (!hasIntersection) {
      return { valid: false, expireAt, tags, reason: 'unmatched_tags' };
    }
  }

  return { valid: true, expireAt, tags };
}
