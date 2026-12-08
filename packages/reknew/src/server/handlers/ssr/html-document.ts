import type { PlatformAdapter } from '../../../types';

export const PERSONALIZED_HTML_CACHE_CONTROL = 'private, no-store, no-cache, no-transform';

export function formatPublicCacheControl(sMaxAgeSeconds: number, swrSeconds?: number): string {
  const base = `public, max-age=0, s-maxage=${Math.max(0, sMaxAgeSeconds)}`;
  if (swrSeconds !== undefined && swrSeconds > 0) {
    return `${base}, stale-while-revalidate=${swrSeconds}`;
  }
  return base;
}

export function filterPublicCacheTags(tags: string[]): string[] {
  return tags.filter((t) => !t.startsWith('__rk_'));
}

export function applyPublicCacheHeaders(
  headers: Headers,
  meta: {
    sMaxAgeSeconds: number;
    swrSeconds?: number;
    tags: string[];
    platform?: PlatformAdapter;
  },
): void {
  headers.set('Cache-Control', formatPublicCacheControl(meta.sMaxAgeSeconds, meta.swrSeconds));
  if (meta.tags.length > 0) {
    headers.set('Cache-Tag', meta.tags.join(', '));
  }
  if (meta.platform?.formatCdnHeaders) {
    const cdnHeaders = meta.platform.formatCdnHeaders({
      sMaxAgeSeconds: meta.sMaxAgeSeconds,
      swrSeconds: meta.swrSeconds,
      tags: meta.tags,
    });
    for (const [key, value] of Object.entries(cdnHeaders)) {
      headers.set(key, value);
    }
  }
}

export function createNonceSentinel(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte !== undefined) {
      hex += byte.toString(16).padStart(2, '0');
    }
  }
  return `__REKNEW_NONCE__${hex}__`;
}

export function replaceNonceSentinelAttributes(
  html: string,
  sentinel: string,
  nonce: string,
): string {
  return html.replaceAll(`nonce="${sentinel}"`, `nonce="${nonce}"`);
}

export function serializeCachedHtmlTemplate(sentinel: string, html: string): string {
  return JSON.stringify({ sentinel, html });
}

export function hydrateCachedHtmlTemplate(jsonPayload: string, nonce: string): string {
  try {
    const parsed = JSON.parse(jsonPayload) as { sentinel?: unknown; html?: unknown };
    if (typeof parsed.sentinel === 'string' && typeof parsed.html === 'string') {
      return replaceNonceSentinelAttributes(parsed.html, parsed.sentinel, nonce);
    }
  } catch {}
  return jsonPayload;
}

export function buildCanonicalSearchSuffix(
  searchParams: URLSearchParams,
  options: { cacheQueryAllowlist?: string[]; cacheQueryIgnore?: string[] },
): string {
  const allowSet = options.cacheQueryAllowlist ? new Set(options.cacheQueryAllowlist) : null;
  const ignoreSet = options.cacheQueryIgnore ? new Set(options.cacheQueryIgnore) : null;
  const entries = Array.from(searchParams.entries()).filter(([k]) => {
    if (allowSet && !allowSet.has(k)) {
      return false;
    }
    if (ignoreSet?.has(k)) {
      return false;
    }
    return true;
  });
  if (entries.length === 0) {
    return '';
  }
  entries.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });
  const normalized = new URLSearchParams(entries).toString();
  return normalized ? `?${normalized}` : '';
}

export function injectCacheScriptIntoEarlyHead(
  earlyHeadHtml: string,
  cacheScriptBlock: string,
): string {
  const rootDivIdx = earlyHeadHtml.lastIndexOf('<div id="');
  return rootDivIdx !== -1
    ? `${earlyHeadHtml.slice(0, rootDivIdx)}${cacheScriptBlock}\n  ${earlyHeadHtml.slice(rootDivIdx)}`
    : `${earlyHeadHtml}${cacheScriptBlock}`;
}
