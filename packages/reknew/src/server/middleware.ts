import type { MiddlewareContext, MiddlewareDefinition, PlatformAdapter } from '../types';
import { flushContextInvalidations } from './cache-invalidation';
import type { ServerMemoryCache } from './memory-cache';
import {
  type RequestContextData,
  runWithRequestContext,
  type SetCookieOptions,
} from './request-context';
import { mergePendingContextHeaders } from './response-headers';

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

/**
 * Executes an HTTP middleware definition around a downstream Web Standards handler
 * inside the active RequestContext when the request pathname matches the configured pattern.
 */
export async function runMiddleware(
  request: Request,
  middlewareDef: MiddlewareDefinition,
  ctx: RequestContextData,
  downstream: (rewrittenRequest?: Request) => Promise<Response>,
  memoryCache?: ServerMemoryCache,
  platform?: PlatformAdapter,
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
    rewrite: (target: string | URL) => {
      const rewrittenUrl = new URL(target, request.url);
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
      const rewrittenReq = new Request(rewrittenUrl.href, {
        method: request.method,
        headers: new Headers(request.headers),
        ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
      } as RequestInit);
      return downstream(rewrittenReq);
    },
    requestId: ctx.requestId,
    getCookies: () => ctx.getCookies(),
    getSessionUser: <T = unknown>() => ctx.getSessionUser<T>(),
    resolveSessionUser: <T = unknown>() =>
      ctx.resolveSessionUserAsync
        ? ctx.resolveSessionUserAsync<T>()
        : Promise.resolve(ctx.getSessionUser<T>()),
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

  if (ctx.invalidatedTags.size > 0 || ctx.invalidatedKeys.size > 0) {
    await flushContextInvalidations(ctx, memoryCache, {
      clearAfterFlush: true,
      platform,
    });
  }

  return mergePendingContextHeaders(rawResponse, ctx);
}
