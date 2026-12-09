import type { RequestContextData } from './request-context';

export const PROTECTED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'content-type',
  'content-length',
  'transfer-encoding',
  'cache-control',
  'content-security-policy',
  'etag',
  'x-reknew-shell',
  'x-reload-required',
]);

export function mergeContextResponseHeaders(target: Headers, ctx: RequestContextData): void {
  const source = ctx.getResponseHeaders?.();
  if (!source) {
    return;
  }
  const cookies = typeof source.getSetCookie === 'function' ? source.getSetCookie() : [];
  for (const cookie of cookies) {
    target.append('Set-Cookie', cookie);
  }
  const appendedNames = ctx.getAppendedResponseHeaderNames?.();
  source.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!PROTECTED_RESPONSE_HEADERS.has(lower)) {
      if (appendedNames?.has(lower)) {
        target.append(key, value);
      } else {
        target.set(key, value);
      }
    }
  });
}

export function mergePendingContextHeaders(
  rawResponse: Response,
  ctx: RequestContextData,
): Response {
  const ctxHeaders = ctx.getResponseHeaders?.();
  if (!ctxHeaders) {
    return rawResponse;
  }

  const resCookies =
    typeof rawResponse.headers.getSetCookie === 'function'
      ? rawResponse.headers.getSetCookie()
      : [];
  const existingCookieCounts = new Map<string, number>();
  for (const cookie of resCookies) {
    existingCookieCounts.set(cookie, (existingCookieCounts.get(cookie) ?? 0) + 1);
  }

  const ctxCookies = typeof ctxHeaders.getSetCookie === 'function' ? ctxHeaders.getSetCookie() : [];
  const pendingCookies: string[] = [];
  for (const cookie of ctxCookies) {
    const remaining = existingCookieCounts.get(cookie) ?? 0;
    if (remaining > 0) {
      existingCookieCounts.set(cookie, remaining - 1);
    } else {
      pendingCookies.push(cookie);
    }
  }

  const appendedNames = ctx.getAppendedResponseHeaderNames?.();
  const pendingHeaders: Array<{ key: string; value: string; append: boolean }> = [];
  ctxHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (PROTECTED_RESPONSE_HEADERS.has(lower)) {
      return;
    }
    const isAppended = Boolean(appendedNames?.has(lower));
    const currentValue = rawResponse.headers.get(key);
    if (isAppended) {
      if (!currentValue?.includes(value)) {
        pendingHeaders.push({ key, value, append: true });
      }
    } else if (currentValue !== value) {
      pendingHeaders.push({ key, value, append: false });
    }
  });

  if (pendingCookies.length === 0 && pendingHeaders.length === 0) {
    return rawResponse;
  }

  const finalHeaders = new Headers(rawResponse.headers);
  for (const cookie of pendingCookies) {
    finalHeaders.append('Set-Cookie', cookie);
  }
  for (const entry of pendingHeaders) {
    if (entry.append) {
      finalHeaders.append(entry.key, entry.value);
    } else {
      finalHeaders.set(entry.key, entry.value);
    }
  }

  return new Response(rawResponse.body, {
    status: rawResponse.status,
    statusText: rawResponse.statusText,
    headers: finalHeaders,
  });
}
