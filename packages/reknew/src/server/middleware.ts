import type { MiddlewareContext, MiddlewareDefinition } from '../types';
import {
  type RequestContextData,
  runWithRequestContext,
  type SetCookieOptions,
} from './request-context';

const PROTECTED_RESPONSE_HEADERS = new Set([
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

const compiledMatcherCache = new Map<string, RegExp>();

function escapeRegexSegment(segment: string): string {
  return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileMatcherPattern(rawPattern: string): RegExp {
  const cached = compiledMatcherCache.get(rawPattern);
  if (cached) {
    return cached;
  }

  const pattern = rawPattern.startsWith('/') ? rawPattern : `/${rawPattern}`;
  let regex: RegExp;

  if (pattern === '/') {
    regex = /^\/?$/;
  } else if (pattern === '/*') {
    regex = /^\/.*$/;
  } else {
    const segments = pattern.split('/').filter(Boolean);
    let regexBody = '';
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i] ?? '';
      if ((seg.startsWith(':') && seg.endsWith('*')) || seg === '*') {
        regexBody += '(?:/.*)?';
      } else if (seg.startsWith(':') && seg.length > 1) {
        regexBody += '/[^/]+';
      } else {
        regexBody += `/${escapeRegexSegment(seg)}`;
      }
    }
    const lastSeg = segments[segments.length - 1] ?? '';
    const hasTrailingWildcard =
      segments.length > 0 &&
      ((lastSeg.startsWith(':') && lastSeg.endsWith('*')) || lastSeg === '*');
    regex = new RegExp(hasTrailingWildcard ? `^${regexBody}$` : `^${regexBody}/?$`);
  }

  compiledMatcherCache.set(rawPattern, regex);
  return regex;
}

/**
 * Checks whether a URL pathname satisfies an optional middleware matcher rule.
 * Matches all paths when matcher is undefined.
 */
export function matchesMiddlewarePattern(pathname: string, matcher?: string | string[]): boolean {
  if (matcher === undefined) {
    return true;
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const patterns = Array.isArray(matcher) ? matcher : [matcher];
  for (const pattern of patterns) {
    if (compileMatcherPattern(pattern).test(normalizedPath)) {
      return true;
    }
  }
  return false;
}

function mergePendingContextHeaders(rawResponse: Response, ctx: RequestContextData): Response {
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

/**
 * Executes an HTTP middleware definition around a downstream Web Standards handler
 * inside the active RequestContext when the request pathname matches the configured pattern.
 */
export async function runMiddleware(
  request: Request,
  middlewareDef: MiddlewareDefinition,
  ctx: RequestContextData,
  downstream: () => Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  if (!matchesMiddlewarePattern(url.pathname, middlewareDef.config?.matcher)) {
    return downstream();
  }

  let nextPromise: Promise<Response> | null = null;
  const middlewareContext: MiddlewareContext = {
    next: () => {
      if (!nextPromise) {
        nextPromise = downstream();
      }
      return nextPromise;
    },
    requestId: ctx.requestId,
    getCookies: () => ctx.getCookies(),
    getSessionUser: <T = unknown>() => ctx.getSessionUser<T>(),
    setSessionUser: (user: unknown) => {
      ctx.setSessionUser?.(user);
    },
    set: <T = unknown>(key: string, value: T) => {
      ctx.set?.(key, value);
    },
    get: <T = unknown>(key: string) => ctx.get?.<T>(key),
    setCookie: (name: string, value: string, options?: Record<string, unknown>) => {
      ctx.setCookie?.(name, value, options as SetCookieOptions | undefined);
    },
    deleteCookie: (name: string, options?: { path?: string; domain?: string }) => {
      ctx.deleteCookie?.(name, options);
    },
    setResponseHeader: (name: string, value: string) => {
      ctx.setResponseHeader?.(name, value);
    },
    appendResponseHeader: (name: string, value: string) => {
      ctx.appendResponseHeader?.(name, value);
    },
  };

  const rawResponse = await runWithRequestContext(ctx, () =>
    middlewareDef.handler(request, middlewareContext),
  );

  return mergePendingContextHeaders(rawResponse, ctx);
}
