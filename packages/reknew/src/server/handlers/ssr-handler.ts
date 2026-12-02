import React from 'react';
import { renderToReadableStream } from 'react-dom/server';
import { DataCacheProvider, RouterRoot } from 'reknew';
import {
  canonicalJson,
  normalizeLoaderData,
  safeJsonSerialize,
} from '../../runtime/cache/canonical-json';
import { createDataCache } from '../../runtime/cache/data-cache';
import { renderHeadElements } from '../../runtime/react/head';
import { resolveLoaderArgs } from '../../runtime/route-args';
import type {
  AnyServerLoader,
  DebugLoaderLogEntry,
  DebugLogEvent,
  DebugSsrLogEvent,
  ErrorEnvelope,
  MatchedRoute,
  NotFoundEnvelope,
  RedirectEnvelope,
  ReknewDebugOptions,
  RouteManifest,
  SsrShellCacheMode,
} from '../../types';
import { createDebugLogger } from '../debug-logger';
import { generateWeakEtag, matchesIfNoneMatch } from '../etag';
import { getServerLoaderById, invokeValidatedLoader } from '../loader-action';
import { buildLoaderCacheKey, evaluateLoaderTagsSafe, parseLoaderArgsSafe } from '../loader-key';
import type { ServerMemoryCache } from '../memory-cache';
import {
  createRequestContext,
  getRequestContext,
  mergeContextResponseHeaders,
  type RequestContextData,
  runWithRequestContext,
} from '../request-context';
import { deriveUserScope } from '../user-scope';
import {
  createCspHeader,
  generateCspNonce,
  generateEarlyHeadHtml,
  generatePushScript,
} from './early-head';

function filterPublicCacheTags(tags: string[]): string[] {
  return tags.filter((t) => !t.startsWith('__rk_'));
}

function createNonceSentinel(): string {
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

const PERSONALIZED_HTML_CACHE_CONTROL = 'private, no-store, no-cache, no-transform';

function replaceNonceSentinelAttributes(html: string, sentinel: string, nonce: string): string {
  return html.replaceAll(`nonce="${sentinel}"`, `nonce="${nonce}"`);
}

function serializeCachedHtmlTemplate(sentinel: string, html: string): string {
  return JSON.stringify({ sentinel, html });
}

function hydrateCachedHtmlTemplate(jsonPayload: string, nonce: string): string {
  try {
    const parsed = JSON.parse(jsonPayload) as { sentinel?: unknown; html?: unknown };
    if (typeof parsed.sentinel === 'string' && typeof parsed.html === 'string') {
      return replaceNonceSentinelAttributes(parsed.html, parsed.sentinel, nonce);
    }
  } catch {}
  return jsonPayload;
}

export interface SsrHandlerOptions {
  manifest: RouteManifest;
  buildId?: string;
  bootstrapModules?: string[];
  stylesheets?: string[];
  lang?: string;
  rootId?: string;
  cspTemplate?: string;
  getCookies?: (req: Request) => Record<string, string>;
  getHeaders?: (req: Request) => Headers;
  getSessionUser?: (req: Request) => Promise<unknown> | unknown;
  resolveUserScope?: (req: Request) => Promise<string> | string;
  userScopeSecret?: string;
  serverMemoryCache?: ServerMemoryCache;
  /** Controls SSR shell caching behavior: 'all' (STATIC + SHELL), 'static-only' (STATIC only), or 'off' (disabled). Default: 'all'. */
  shellCache?: SsrShellCacheMode;
  /** Maximum wait time in milliseconds for SHELL streaming rendering before falling back to DYNAMIC SSR. Default: 1000. */
  shellTimeoutMs?: number;
  /** Optional allowlist of query parameter keys included in SSR HTML/shell cache keys. */
  cacheQueryAllowlist?: string[];
  /** Optional list of query parameter keys excluded from SSR HTML/shell cache keys (e.g. tracking params). */
  cacheQueryIgnore?: string[];
  debug?: boolean | ReknewDebugOptions;
  onLog?: (event: DebugLogEvent) => void;
}

function buildCanonicalSearchSuffix(
  searchParams: URLSearchParams,
  options: SsrHandlerOptions,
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

function isRedirectEnvelope(value: unknown): value is RedirectEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'redirect' &&
    typeof (value as Record<string, unknown>).location === 'string'
  );
}

function isNotFoundEnvelope(value: unknown): value is NotFoundEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'notFound'
  );
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'error'
  );
}

const explicitPreloadArgsMap = new WeakMap<object, unknown>();

function resolveEffectiveLoaderArgs(
  loader: AnyServerLoader,
  params: Record<string, string>,
  searchParams: URLSearchParams,
): unknown {
  if (explicitPreloadArgsMap.has(loader)) {
    return explicitPreloadArgsMap.get(loader);
  }
  return resolveLoaderArgs(loader, params, searchParams);
}

function buildEffectiveMatchedRoute(
  matchedRoute: MatchedRoute,
  effectiveSearchParams: URLSearchParams,
): MatchedRoute {
  if (typeof matchedRoute.preloadLoaders !== 'function') {
    return matchedRoute;
  }

  let extraItems: ReturnType<NonNullable<MatchedRoute['preloadLoaders']>> = [];
  try {
    const raw = matchedRoute.preloadLoaders({
      params: matchedRoute.params,
      searchParams: effectiveSearchParams,
    });
    if (Array.isArray(raw)) {
      extraItems = raw;
    }
  } catch {
    return matchedRoute;
  }

  if (extraItems.length === 0) {
    return matchedRoute;
  }

  const combinedLoaders: AnyServerLoader[] = [];
  const seenKeys = new Set<string>();

  for (const loader of matchedRoute.loaders ?? []) {
    const rawArgs = resolveLoaderArgs(loader, matchedRoute.params, effectiveSearchParams);
    seenKeys.add(buildLoaderCacheKey(loader.id, rawArgs));
    combinedLoaders.push(loader);
  }

  for (const item of extraItems) {
    if (!item?.loader) {
      continue;
    }
    const targetLoader = item.loader as AnyServerLoader;
    const key = buildLoaderCacheKey(targetLoader.id, item.args);
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);

    const wrappedLoader =
      typeof targetLoader === 'function'
        ? (Object.defineProperties(
            (args?: unknown) => targetLoader(args),
            Object.getOwnPropertyDescriptors(targetLoader),
          ) as AnyServerLoader)
        : (Object.defineProperties(
            {},
            Object.getOwnPropertyDescriptors(targetLoader),
          ) as AnyServerLoader);

    explicitPreloadArgsMap.set(wrappedLoader, item.args);
    combinedLoaders.push(wrappedLoader);
  }

  return {
    ...matchedRoute,
    loaders: combinedLoaders,
  };
}

function isPurePublicRoute(matchedRoute: MatchedRoute): boolean {
  if (matchedRoute.head?.loader) {
    const headScope = matchedRoute.head.loader.options?.scope ?? matchedRoute.head.loader.scope;
    if (headScope !== 'public') {
      return false;
    }
  }
  if (matchedRoute.loaders) {
    for (const loader of matchedRoute.loaders) {
      const scope = loader.options?.scope ?? loader.scope;
      if (scope !== 'public') {
        return false;
      }
    }
  }
  return true;
}

function classifyRouteLoaders(matchedRoute: MatchedRoute): {
  isPurePublic: boolean;
  isMixed: boolean;
  publicLoaders: AnyServerLoader[];
  privateLoaders: AnyServerLoader[];
} {
  const publicLoaders: AnyServerLoader[] = [];
  const privateLoaders: AnyServerLoader[] = [];

  if (matchedRoute.loaders) {
    for (const loader of matchedRoute.loaders) {
      const scope = loader.options?.scope ?? loader.scope;
      if (scope === 'public') {
        publicLoaders.push(loader);
      } else {
        privateLoaders.push(loader);
      }
    }
  }

  const isPurePublic = isPurePublicRoute(matchedRoute);
  const headLoaderScope = matchedRoute.head?.loader
    ? (matchedRoute.head.loader.options?.scope ?? matchedRoute.head.loader.scope)
    : undefined;
  const isMixed =
    publicLoaders.length > 0 &&
    privateLoaders.length > 0 &&
    (!matchedRoute.head?.loader || headLoaderScope === 'public');

  return { isPurePublic, isMixed, publicLoaders, privateLoaders };
}

const SSR_CONTROL_SENTINEL = Symbol('reknewSsrControl');

interface ResolvedPublicLoaderEntry {
  data: unknown;
  etag: string;
  tags: string[];
  serverStaleTime: number;
  staleTime: number;
  remainingTtlMs: number;
  status: 'HIT' | 'MISS';
  durationMs: number;
  validatedArgs: unknown;
}

async function resolvePublicLoaderEntry(
  loader: AnyServerLoader,
  args: unknown,
  memoryCache?: ServerMemoryCache,
  preValidated?: { value: unknown },
): Promise<ResolvedPublicLoaderEntry | RedirectEnvelope | NotFoundEnvelope> {
  const publicContext = createRequestContext({
    currentScope: 'public',
  });
  return runWithRequestContext(publicContext, async () => {
    const validatedArgs = preValidated
      ? preValidated.value
      : loader.options?.schema
        ? loader.options.schema.parse(args)
        : args;
    const cacheKey = `${loader.id}:${canonicalJson(validatedArgs)}`;
    const serverStaleTime = Math.max(0, loader.options?.serverStaleTime ?? 300_000);
    const staleTime = loader.options?.staleTime ?? 0;
    const start = performance.now();

    if (memoryCache && serverStaleTime > 0) {
      let computedInThisCall = false;
      try {
        const cached = await memoryCache.fetchOrSet(cacheKey, async () => {
          computedInThisCall = true;
          let result: unknown;
          try {
            result = await invokeValidatedLoader(loader, validatedArgs);
          } catch (err) {
            if (isRedirectEnvelope(err) || isNotFoundEnvelope(err) || isErrorEnvelope(err)) {
              throw { [SSR_CONTROL_SENTINEL]: err };
            }
            throw err;
          }
          if (isRedirectEnvelope(result) || isNotFoundEnvelope(result) || isErrorEnvelope(result)) {
            throw { [SSR_CONTROL_SENTINEL]: result };
          }
          const normalizedResult = normalizeLoaderData(result);
          const jsonStr = canonicalJson(normalizedResult);
          const etag = generateWeakEtag(jsonStr);
          const tags = loader.options?.cacheTag ? loader.options.cacheTag(validatedArgs) : [];
          const normalizedTags = Array.isArray(tags) ? tags : [];
          const completedAt = Date.now();
          return {
            jsonPayload: JSON.stringify({
              data: normalizedResult,
              etag,
              tags: normalizedTags,
              serverStaleTime,
            }),
            etag,
            tags: normalizedTags,
            createdAt: completedAt,
            ttlMs: serverStaleTime,
          };
        });

        const remainingTtlMs = Math.max(0, cached.createdAt + cached.ttlMs - Date.now());
        let data: unknown;
        try {
          const parsed = JSON.parse(cached.jsonPayload) as Record<string, unknown>;
          data = parsed && typeof parsed === 'object' && 'data' in parsed ? parsed.data : parsed;
        } catch {
          data = cached.jsonPayload;
        }

        if (isRedirectEnvelope(data) || isNotFoundEnvelope(data)) {
          return data;
        }
        if (isErrorEnvelope(data)) {
          return {
            data,
            etag: '',
            tags: [],
            serverStaleTime: 0,
            staleTime,
            remainingTtlMs: 0,
            status: computedInThisCall ? 'MISS' : 'HIT',
            durationMs: performance.now() - start,
            validatedArgs,
          };
        }

        return {
          data,
          etag: cached.etag,
          tags: cached.tags,
          serverStaleTime,
          staleTime,
          remainingTtlMs,
          status: computedInThisCall ? 'MISS' : 'HIT',
          durationMs: performance.now() - start,
          validatedArgs,
        };
      } catch (err) {
        if (err && typeof err === 'object' && SSR_CONTROL_SENTINEL in err) {
          const sentinel = (
            err as Record<
              typeof SSR_CONTROL_SENTINEL,
              RedirectEnvelope | NotFoundEnvelope | ErrorEnvelope
            >
          )[SSR_CONTROL_SENTINEL];
          if (isErrorEnvelope(sentinel)) {
            return {
              data: sentinel,
              etag: '',
              tags: [],
              serverStaleTime: 0,
              staleTime,
              remainingTtlMs: 0,
              status: 'MISS',
              durationMs: performance.now() - start,
              validatedArgs,
            };
          }
          return sentinel;
        }
        throw err;
      }
    }

    let result: unknown;
    try {
      result = await invokeValidatedLoader(loader, validatedArgs);
    } catch (err) {
      if (isRedirectEnvelope(err) || isNotFoundEnvelope(err)) {
        return err;
      }
      if (isErrorEnvelope(err)) {
        return {
          data: err,
          etag: '',
          tags: [],
          serverStaleTime: 0,
          staleTime,
          remainingTtlMs: 0,
          status: 'MISS',
          durationMs: performance.now() - start,
          validatedArgs,
        };
      }
      throw err;
    }
    const durationMs = performance.now() - start;
    if (isRedirectEnvelope(result) || isNotFoundEnvelope(result)) {
      return result;
    }
    if (isErrorEnvelope(result)) {
      return {
        data: result,
        etag: '',
        tags: [],
        serverStaleTime: 0,
        staleTime,
        remainingTtlMs: 0,
        status: 'MISS',
        durationMs,
        validatedArgs,
      };
    }

    const normalizedResult = normalizeLoaderData(result);
    const jsonStr = canonicalJson(normalizedResult);
    const etag = generateWeakEtag(jsonStr);
    const tags = loader.options?.cacheTag ? loader.options.cacheTag(validatedArgs) : [];
    const normalizedTags = Array.isArray(tags) ? tags : [];

    return {
      data: normalizedResult,
      etag,
      tags: normalizedTags,
      serverStaleTime,
      staleTime,
      remainingTtlMs: serverStaleTime,
      status: 'MISS',
      durationMs,
      validatedArgs,
    };
  });
}

async function resolveEffectiveSessionUser(
  request: Request,
  options: SsrHandlerOptions,
): Promise<unknown> {
  const existingCtx = getRequestContext();
  if (existingCtx && existingCtx.currentScope !== 'public') {
    const existingUser = existingCtx.getSessionUser();
    if (existingUser !== undefined) {
      return existingUser;
    }
  }
  return options.getSessionUser ? await options.getSessionUser(request) : undefined;
}

async function renderNotFoundHtmlResponse(
  request: Request,
  options: SsrHandlerOptions,
  // biome-ignore lint/suspicious/noExplicitAny: dynamic not-found component
  notFoundComp: React.ComponentType<any> | undefined,
  // biome-ignore lint/suspicious/noExplicitAny: dynamic layout components
  layouts: Array<React.ComponentType<any> | undefined>,
  requestContext?: RequestContextData,
  layoutParams: Record<string, string> = {},
): Promise<Response> {
  if (!notFoundComp) {
    const nfHeaders = new Headers({
      'Content-Type': 'text/plain; charset=utf-8',
    });
    if (requestContext) {
      mergeContextResponseHeaders(nfHeaders, requestContext);
    }
    return new Response(request.method === 'HEAD' ? null : 'Not Found', {
      status: 404,
      headers: nfHeaders,
    });
  }

  const nonce = generateCspNonce();
  const csp = createCspHeader(nonce, options.cspTemplate);
  const nfHeaders = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    'Content-Security-Policy': csp,
  });
  if (request.method === 'HEAD') {
    if (requestContext) {
      mergeContextResponseHeaders(nfHeaders, requestContext);
    }
    return new Response(null, { status: 404, headers: nfHeaders });
  }

  const reqUrl = new URL(request.url);
  const initialPath = `${reqUrl.pathname}${reqUrl.search}`;
  const effectiveMemoryCache =
    (options.shellCache ?? 'all') === 'off' ? undefined : options.serverMemoryCache;
  const activeNotFoundParentCtx = getRequestContext();
  const inheritedNotFoundPrivateCtx =
    activeNotFoundParentCtx && activeNotFoundParentCtx.currentScope !== 'public'
      ? activeNotFoundParentCtx
      : undefined;
  const effectiveCtx =
    requestContext ??
    createRequestContext({
      requestId: inheritedNotFoundPrivateCtx?.requestId ?? nonce,
      currentScope: 'private',
      cookies: options.getCookies ? options.getCookies(request) : {},
      headers: options.getHeaders ? options.getHeaders(request) : request.headers,
      sessionUser: await resolveEffectiveSessionUser(request, options),
      locals: inheritedNotFoundPrivateCtx?.getLocalsMap?.(),
    });
  const resolvedNotFoundCache: Record<string, unknown> = {};
  const cache = createDataCache({
    disableGc: true,
    fetcher: async (loaderId, args) => {
      const l = getServerLoaderById(loaderId);
      if (!l) {
        return { status: 404 };
      }
      const loaderScope = (l.options?.scope ?? l.scope) === 'public' ? 'public' : 'private';
      if (loaderScope === 'public') {
        const entry = await runWithRequestContext(effectiveCtx, () =>
          resolvePublicLoaderEntry(l, args, effectiveMemoryCache),
        );
        if (isRedirectEnvelope(entry) || isNotFoundEnvelope(entry)) {
          return { status: 200, data: entry };
        }
        resolvedNotFoundCache[`${loaderId}:${canonicalJson(args)}`] = {
          data: entry.data,
          etag: entry.etag,
          tags: entry.tags,
          scope: 'public',
          serverStaleTime: entry.remainingTtlMs,
          staleTime: entry.staleTime,
        };
        return { status: 200, data: entry.data };
      }
      const validatedArgs = l.options?.schema ? l.options.schema.parse(args) : args;
      const data = await runWithRequestContext(effectiveCtx, () =>
        invokeValidatedLoader(l, validatedArgs),
      );
      const normalized = normalizeLoaderData(data);
      resolvedNotFoundCache[`${loaderId}:${canonicalJson(args)}`] = {
        data: normalized,
        etag: generateWeakEtag(canonicalJson(normalized)),
        tags: evaluateLoaderTagsSafe(l, validatedArgs),
        scope: 'private',
        serverStaleTime: l.options?.serverStaleTime ?? l.options?.staleTime ?? 300_000,
        staleTime: l.options?.staleTime ?? 0,
      };
      return { status: 200, data: normalized };
    },
  });

  let element: React.ReactElement = React.createElement(
    React.Suspense,
    { fallback: null },
    React.createElement(notFoundComp),
  );
  const layoutProps = {
    params: layoutParams,
    searchParams: reqUrl.searchParams,
  };
  for (let i = layouts.length - 1; i >= 0; i--) {
    const Layout = layouts[i];
    if (Layout) {
      element = React.createElement(
        React.Suspense,
        { fallback: null },
        React.createElement(Layout, layoutProps, element),
      );
    }
  }
  const tree = React.createElement(
    DataCacheProvider,
    { cache },
    React.createElement(RouterRoot, { initialPath }, element),
  );

  const reactHtml = await runWithRequestContext(effectiveCtx, async () => {
    const reactStream = await renderToReadableStream(tree, {
      bootstrapModules: options.bootstrapModules,
      nonce,
    });
    await reactStream.allReady;

    const reader = reactStream.getReader();
    const decoder = new TextDecoder();
    let output = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        output += decoder.decode(value, { stream: true });
      }
    }
    output += decoder.decode();
    return output;
  });

  mergeContextResponseHeaders(nfHeaders, effectiveCtx);

  const earlyHeadHtml = generateEarlyHeadHtml({
    nonce,
    headHtml: '',
    stylesheets: options.stylesheets,
    lang: options.lang,
    rootId: options.rootId,
  });
  const initialCacheJson = safeJsonSerialize({
    ...resolvedNotFoundCache,
    __notFound: true,
    ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
  });
  const cacheScriptTag = `<script type="application/json" id="__REKNEW_CACHE__">${initialCacheJson}</script>`;
  const rootDivIdx = earlyHeadHtml.lastIndexOf('<div id="');
  const streamHeadHtml =
    rootDivIdx !== -1
      ? `${earlyHeadHtml.slice(0, rootDivIdx)}${cacheScriptTag}\n  ${earlyHeadHtml.slice(rootDivIdx)}`
      : `${earlyHeadHtml}${cacheScriptTag}`;
  const html = `${streamHeadHtml}${reactHtml}</div>\n</body>\n</html>`;

  return new Response(html, {
    status: 404,
    headers: nfHeaders,
  });
}

/**
 * Handles streaming SSR request with early head flush and data cache injection.
 */
export async function handleSsr(request: Request, options: SsrHandlerOptions): Promise<Response> {
  const ssrStartTime = performance.now();
  const emitDebugLog = (event: DebugSsrLogEvent) => {
    if (options.onLog) {
      options.onLog(event);
    } else if (options.debug) {
      const logger = createDebugLogger({ debug: options.debug });
      logger.log(event);
    }
  };

  const url = new URL(request.url);
  const rawMatchedRoute = options.manifest.match(url.pathname);

  if (!rawMatchedRoute) {
    return renderNotFoundHtmlResponse(request, options, options.manifest.notFound, [
      options.manifest.rootLayout,
    ]);
  }

  const shellCacheMode = options.shellCache ?? 'all';
  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
  const searchSuffix = buildCanonicalSearchSuffix(url.searchParams, options);
  const routerInitialSearch =
    options.cacheQueryAllowlist || options.cacheQueryIgnore ? searchSuffix : url.search;
  const effectiveSearchParams =
    options.cacheQueryAllowlist || options.cacheQueryIgnore
      ? new URLSearchParams(searchSuffix)
      : url.searchParams;
  const matchedRoute = buildEffectiveMatchedRoute(rawMatchedRoute, effectiveSearchParams);
  const isPurePublic = isPurePublicRoute(matchedRoute);
  const cacheKey = `shell:${url.pathname}${searchSuffix}`;

  if (isPurePublic && isGetOrHead && options.serverMemoryCache && shellCacheMode !== 'off') {
    const cached = await options.serverMemoryCache.get(cacheKey);
    if (cached) {
      const durationMs = performance.now() - ssrStartTime;
      const remainingHtmlTtlMs = Math.max(0, cached.createdAt + cached.ttlMs - Date.now());
      const ttlSeconds = Math.max(0, Math.round(remainingHtmlTtlMs / 1000));
      const debugLoaders: DebugLoaderLogEntry[] = await Promise.all(
        (matchedRoute.loaders ?? []).map(async (loader) => {
          const rawArgs = resolveEffectiveLoaderArgs(
            loader,
            matchedRoute.params,
            effectiveSearchParams,
          );
          const validatedArgs = parseLoaderArgsSafe(loader, rawArgs).value;
          const tags = evaluateLoaderTagsSafe(loader, validatedArgs);
          let loaderTtlSeconds = ttlSeconds;
          if (options.serverMemoryCache) {
            const loaderKey = buildLoaderCacheKey(loader.id, validatedArgs);
            const cachedLoader = await options.serverMemoryCache.get(loaderKey);
            if (cachedLoader) {
              const loaderRemainingMs = Math.max(
                0,
                cachedLoader.createdAt + cachedLoader.ttlMs - Date.now(),
              );
              loaderTtlSeconds = Math.max(0, Math.round(loaderRemainingMs / 1000));
            }
          }
          return {
            scope: (loader.options?.scope ?? loader.scope ?? 'public') as 'public' | 'private',
            name: loader.id || loader.name || 'loader',
            args: validatedArgs as Record<string, unknown>,
            status: 'HIT' as const,
            durationMs: 0.0,
            ttlSeconds: loaderTtlSeconds,
            tags,
          };
        }),
      );

      emitDebugLog({
        kind: 'ssr',
        mode: 'STATIC',
        path: url.pathname,
        status: 'HIT',
        durationMs,
        ttlSeconds,
        loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
      });

      const ifNoneMatch = request.headers.get('if-none-match');
      if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, cached.etag)) {
        const headers = new Headers();
        headers.set('ETag', cached.etag);
        headers.set(
          'Cache-Control',
          `public, max-age=0, s-maxage=${ttlSeconds}, stale-while-revalidate=60`,
        );
        const publicCachedTags = filterPublicCacheTags(cached.tags);
        if (publicCachedTags.length > 0) {
          headers.set('Cache-Tag', publicCachedTags.join(', '));
        }
        return new Response(null, { status: 304, headers });
      }

      const reqNonce = generateCspNonce();
      const reqCsp = createCspHeader(reqNonce, options.cspTemplate);
      const html = hydrateCachedHtmlTemplate(cached.jsonPayload, reqNonce);

      const headers = new Headers();
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', reqCsp);
      headers.set('ETag', cached.etag);
      headers.set(
        'Cache-Control',
        `public, max-age=0, s-maxage=${ttlSeconds}, stale-while-revalidate=60`,
      );
      const publicCachedTags = filterPublicCacheTags(cached.tags);
      if (publicCachedTags.length > 0) {
        headers.set('Cache-Tag', publicCachedTags.join(', '));
      }

      if (request.method === 'HEAD') {
        return new Response(null, { status: 200, headers });
      }

      return new Response(html, { status: 200, headers });
    }
  }

  const loaderClassification = classifyRouteLoaders(matchedRoute);

  if (
    loaderClassification.isMixed &&
    isGetOrHead &&
    options.serverMemoryCache &&
    shellCacheMode === 'all'
  ) {
    const shellCacheKey = `shell:${url.pathname}${searchSuffix}`;
    let shellTemplate: string | null = null;
    let shellTtlMs: number | undefined;
    let fallbackToDynamic = false;
    const cachedShell = await options.serverMemoryCache.get(shellCacheKey);
    const debugLoaders: DebugLoaderLogEntry[] = [];

    if (cachedShell) {
      shellTemplate = cachedShell.jsonPayload;
      const remainingShellTtlMs = Math.max(
        0,
        cachedShell.createdAt + cachedShell.ttlMs - Date.now(),
      );
      shellTtlMs = remainingShellTtlMs;
      for (const loader of loaderClassification.publicLoaders) {
        const rawArgs = resolveEffectiveLoaderArgs(
          loader,
          matchedRoute.params,
          effectiveSearchParams,
        );
        const args = parseLoaderArgsSafe(loader, rawArgs).value;
        const tags = evaluateLoaderTagsSafe(loader, args);
        let loaderTtlSeconds = Math.max(0, Math.round(remainingShellTtlMs / 1000));
        if (options.serverMemoryCache) {
          const loaderKey = buildLoaderCacheKey(loader.id, args);
          const cachedLoader = await options.serverMemoryCache.get(loaderKey);
          if (cachedLoader) {
            const loaderRemainingMs = Math.max(
              0,
              cachedLoader.createdAt + cachedLoader.ttlMs - Date.now(),
            );
            loaderTtlSeconds = Math.max(0, Math.round(loaderRemainingMs / 1000));
          }
        }
        debugLoaders.push({
          scope: 'public',
          name: loader.id || loader.name || 'loader',
          args: args as Record<string, unknown>,
          status: 'HIT',
          durationMs: 0.0,
          ttlSeconds: loaderTtlSeconds,
          tags,
        });
      }
    } else {
      const publicCache: Record<
        string,
        {
          data: unknown;
          etag?: string;
          tags?: string[];
          scope?: 'public' | 'private';
          serverStaleTime?: number;
          staleTime?: number;
        }
      > = {};
      const publicTags: string[] = [];
      const publicStaleTimes: number[] = [];
      let headHtml = '';

      const effectiveShellMemoryCache = options.serverMemoryCache;
      const publicShellCtx = createRequestContext({ currentScope: 'public' });

      const resolvedHeadPublicByKey = new Map<string, ResolvedPublicLoaderEntry>();
      if (matchedRoute.head) {
        let headLoaderData: unknown;

        if (matchedRoute.head.loader) {
          const headScope =
            matchedRoute.head.loader.options?.scope ?? matchedRoute.head.loader.scope;
          if (headScope === 'public') {
            const loader = matchedRoute.head.loader;
            const args = matchedRoute.head.getArgs
              ? matchedRoute.head.getArgs({
                  params: matchedRoute.params,
                  searchParams: effectiveSearchParams,
                })
              : undefined;

            const entry = await runWithRequestContext(publicShellCtx, () =>
              resolvePublicLoaderEntry(loader, args, effectiveShellMemoryCache),
            );

            if (isRedirectEnvelope(entry)) {
              return new Response(null, {
                status: entry.status ?? 302,
                headers: {
                  Location: entry.location,
                },
              });
            }

            if (isNotFoundEnvelope(entry)) {
              const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
              const layouts =
                matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
              return renderNotFoundHtmlResponse(
                request,
                options,
                notFoundComp,
                layouts,
                undefined,
                matchedRoute.params,
              );
            }

            headLoaderData = entry.data;
            const validatedHeadArgs = entry.validatedArgs;
            const validatedCacheKey = buildLoaderCacheKey(loader.id, validatedHeadArgs);
            resolvedHeadPublicByKey.set(validatedCacheKey, entry);
            const rawCacheKey = buildLoaderCacheKey(loader.id, args);
            publicCache[rawCacheKey] = {
              data: entry.data,
              etag: entry.etag,
              tags: entry.tags,
              scope: 'public',
              serverStaleTime: entry.remainingTtlMs,
              staleTime: entry.staleTime,
            };

            for (const tag of entry.tags) {
              publicTags.push(tag);
            }
            publicTags.push(`__rk_loader:${loader.id}`);
            publicTags.push(`__rk_key:${validatedCacheKey}`);
            publicStaleTimes.push(entry.remainingTtlMs);
          }
        }

        try {
          const headMeta = await matchedRoute.head.resolve({
            data: headLoaderData,
            params: matchedRoute.params,
            searchParams: effectiveSearchParams,
          });

          headHtml = renderHeadElements(headMeta);
        } catch (err) {
          if (isRedirectEnvelope(err)) {
            return new Response(null, {
              status: err.status ?? 302,
              headers: {
                Location: err.location,
              },
            });
          }
          if (isNotFoundEnvelope(err)) {
            const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
            const layouts =
              matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
            return renderNotFoundHtmlResponse(
              request,
              options,
              notFoundComp,
              layouts,
              undefined,
              matchedRoute.params,
            );
          }
          throw err;
        }
      }

      const publicLoaderResults = await Promise.all(
        loaderClassification.publicLoaders.map(async (loader) => {
          const args = resolveEffectiveLoaderArgs(
            loader,
            matchedRoute.params,
            effectiveSearchParams,
          );
          const parsed = parseLoaderArgsSafe(loader, args);
          const validatedKey = buildLoaderCacheKey(loader.id, parsed.value);
          const cacheKey = buildLoaderCacheKey(loader.id, args);
          const reused = resolvedHeadPublicByKey.get(validatedKey);
          const entry =
            reused ??
            (await runWithRequestContext(publicShellCtx, () =>
              resolvePublicLoaderEntry(
                loader,
                args,
                effectiveShellMemoryCache,
                parsed.ok ? { value: parsed.value } : undefined,
              ),
            ));
          return { loader, args, cacheKey, validatedKey, entry };
        }),
      );

      for (const item of publicLoaderResults) {
        if (isRedirectEnvelope(item.entry)) {
          return new Response(null, {
            status: item.entry.status ?? 302,
            headers: {
              Location: item.entry.location,
            },
          });
        }

        if (isNotFoundEnvelope(item.entry)) {
          const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
          const layouts =
            matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
          return renderNotFoundHtmlResponse(
            request,
            options,
            notFoundComp,
            layouts,
            undefined,
            matchedRoute.params,
          );
        }
      }

      for (const item of publicLoaderResults) {
        const entry = item.entry as ResolvedPublicLoaderEntry;
        const entryMeta = {
          data: entry.data,
          etag: entry.etag,
          tags: entry.tags,
          scope: 'public' as const,
          serverStaleTime: entry.remainingTtlMs,
          staleTime: entry.staleTime,
        };
        publicCache[item.cacheKey] = entryMeta;

        for (const tag of entry.tags) {
          publicTags.push(tag);
        }
        publicTags.push(`__rk_loader:${item.loader.id}`);
        publicTags.push(`__rk_key:${item.validatedKey}`);
        publicStaleTimes.push(entry.remainingTtlMs);

        debugLoaders.push({
          scope: 'public',
          name: item.loader.id || item.loader.name || 'loader',
          args: item.args as Record<string, unknown>,
          status: entry.status,
          durationMs: entry.durationMs,
          ttlSeconds: Math.max(0, Math.round(entry.remainingTtlMs / 1000)),
          tags: entry.tags,
        });
      }

      const minPublicStaleTime =
        publicStaleTimes.length > 0 ? Math.min(...publicStaleTimes) : 300_000;
      shellTtlMs = minPublicStaleTime;
      const combinedPublicTags = Array.from(new Set(publicTags));

      const shellDataCache = createDataCache({ suspendOnMissing: true, disableGc: true });
      for (const [key, entry] of Object.entries(publicCache)) {
        shellDataCache.setEntryData(key, entry.data, {
          etag: entry.etag,
          tags: entry.tags,
          scope: entry.scope,
          serverRemainingTtlMs: entry.serverStaleTime,
          staleTime: entry.staleTime,
        });
      }

      const placeholderNonce = createNonceSentinel();
      const shellAppTree = React.createElement(
        DataCacheProvider,
        { cache: shellDataCache },
        React.createElement(RouterRoot, {
          manifest: options.manifest,
          initialPath: `${url.pathname}${routerInitialSearch}`,
          shellMode: true,
        }),
      );

      let hadShellRenderError = false;
      const shellTimeoutMs = options.shellTimeoutMs ?? 1000;
      let shellTimedOut = false;
      const abortController = new AbortController();
      const shellTimer = setTimeout(() => {
        shellTimedOut = true;
        abortController.abort(new Error('Shell render timed out'));
      }, shellTimeoutMs);
      if (typeof (shellTimer as { unref?: () => void }).unref === 'function') {
        (shellTimer as { unref: () => void }).unref();
      }

      let shellReactHtml = '';
      try {
        const shellReactStream = await renderToReadableStream(shellAppTree, {
          bootstrapModules: options.bootstrapModules,
          nonce: placeholderNonce,
          signal: abortController.signal,
          onError() {
            if (!abortController.signal.aborted) {
              hadShellRenderError = true;
            }
          },
        });
        clearTimeout(shellTimer);
        if (shellTimedOut) {
          fallbackToDynamic = true;
        } else {
          abortController.abort('__REKNEW_SHELL_BOUNDARY__');
          const shellReader = shellReactStream.getReader();
          const decoder = new TextDecoder();
          while (true) {
            const { done, value } = await shellReader.read();
            if (done) {
              break;
            }
            if (value) {
              shellReactHtml += decoder.decode(value, { stream: true });
            }
          }
          shellReactHtml += decoder.decode();
        }
      } catch {
        fallbackToDynamic = true;
      } finally {
        clearTimeout(shellTimer);
      }

      if (
        !shellTimedOut &&
        !fallbackToDynamic &&
        shellReactHtml.includes('data-reknew-shell-suspended="1"')
      ) {
        fallbackToDynamic = true;
        if (options.debug !== false) {
          console.warn(
            `[reknew] SSR shell for "${url.pathname}" suspended at the route boundary; falling back to DYNAMIC SSR. Wrap private loader reads in a local <Suspense> boundary to enable shell caching.`,
          );
        }
      }

      if (shellTimedOut || fallbackToDynamic) {
        fallbackToDynamic = true;
      } else {
        const earlyHeadHtml = generateEarlyHeadHtml({
          nonce: placeholderNonce,
          headHtml,
          stylesheets: options.stylesheets,
          lang: options.lang,
          rootId: options.rootId,
        });

        const shellCacheJson = safeJsonSerialize({
          ...publicCache,
          ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
        });
        const shellCacheTag = `<script nonce="${placeholderNonce}">window.__REKNEW_SHELL__ = true;</script>\n  <script type="application/json" id="__REKNEW_CACHE__">${shellCacheJson}</script>`;
        const shellRootIdx = earlyHeadHtml.lastIndexOf('<div id="');
        const shellHeadWithCache =
          shellRootIdx !== -1
            ? `${earlyHeadHtml.slice(0, shellRootIdx)}${shellCacheTag}\n  ${earlyHeadHtml.slice(shellRootIdx)}`
            : `${earlyHeadHtml}${shellCacheTag}`;

        shellTemplate = `${shellHeadWithCache}${shellReactHtml}</div>\n</body>\n</html>`;
        const shellEtag = generateWeakEtag(shellTemplate);
        const serializedShellPayload = serializeCachedHtmlTemplate(placeholderNonce, shellTemplate);

        if (minPublicStaleTime > 0 && !hadShellRenderError) {
          await options.serverMemoryCache.set(shellCacheKey, {
            jsonPayload: serializedShellPayload,
            etag: shellEtag,
            tags: combinedPublicTags,
            createdAt: Date.now(),
            ttlMs: minPublicStaleTime,
          });
        }
        shellTemplate = serializedShellPayload;
      }
    }

    if (!fallbackToDynamic && shellTemplate !== null) {
      const reqNonce = generateCspNonce();
      const reqCsp = createCspHeader(reqNonce, options.cspTemplate);
      const instantiatedShell = hydrateCachedHtmlTemplate(shellTemplate, reqNonce);

      const bodyCloseIndex = instantiatedShell.lastIndexOf('</body>');
      const shellPrefix =
        bodyCloseIndex !== -1 ? instantiatedShell.slice(0, bodyCloseIndex) : instantiatedShell;
      const shellSuffix = bodyCloseIndex !== -1 ? instantiatedShell.slice(bodyCloseIndex) : '';

      const headers = new Headers();
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', reqCsp);
      headers.set('Cache-Control', PERSONALIZED_HTML_CACHE_CONTROL);
      headers.set('X-Reknew-Shell', '1');

      if (request.method === 'HEAD') {
        for (const loader of loaderClassification.privateLoaders) {
          const rawArgs = resolveEffectiveLoaderArgs(
            loader,
            matchedRoute.params,
            effectiveSearchParams,
          );
          const args = parseLoaderArgsSafe(loader, rawArgs).value;
          const tags = evaluateLoaderTagsSafe(loader, args);
          debugLoaders.push({
            scope: 'private',
            name: loader.id || loader.name || 'loader',
            args: args as Record<string, unknown>,
            status: 'MISS',
            tags,
          });
        }
        const headDurationMs = performance.now() - ssrStartTime;
        emitDebugLog({
          kind: 'ssr',
          mode: 'SHELL',
          path: url.pathname,
          shellStatus: cachedShell ? 'HIT' : 'MISS',
          shellDurationMs: headDurationMs,
          totalDurationMs: headDurationMs,
          ttlSeconds:
            shellTtlMs !== undefined ? Math.max(0, Math.round(shellTtlMs / 1000)) : undefined,
          loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
        });
        return new Response(null, { status: 200, headers });
      }

      const shellDurationMs = performance.now() - ssrStartTime;

      const sessionUser = await resolveEffectiveSessionUser(request, options);
      const ssrUserScope = await deriveUserScope({
        request,
        resolveUserScope: options.resolveUserScope,
        sessionUser,
        userScopeSecret: options.userScopeSecret,
      });

      const activeShellParentCtx = getRequestContext();
      const inheritedShellPrivateCtx =
        activeShellParentCtx && activeShellParentCtx.currentScope !== 'public'
          ? activeShellParentCtx
          : undefined;
      const requestContext = createRequestContext({
        requestId: inheritedShellPrivateCtx?.requestId ?? reqNonce,
        currentScope: 'private',
        cookies: options.getCookies ? options.getCookies(request) : {},
        headers: options.getHeaders ? options.getHeaders(request) : request.headers,
        sessionUser,
        locals: inheritedShellPrivateCtx?.getLocalsMap?.(),
      });

      const encoder = new TextEncoder();
      const prefixBytes = encoder.encode(shellPrefix);
      const suffixBytes = encoder.encode(shellSuffix);
      let shellCancelled = false;
      const enqueueShellChunk = (
        controller: ReadableStreamDefaultController<Uint8Array>,
        chunk: Uint8Array,
      ) => {
        if (shellCancelled) {
          return;
        }
        try {
          controller.enqueue(chunk);
        } catch {
          shellCancelled = true;
        }
      };

      const shellStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          enqueueShellChunk(controller, prefixBytes);

          enqueueShellChunk(
            controller,
            encoder.encode(generatePushScript(reqNonce, '__reknew_userScope__', ssrUserScope)),
          );

          const privateDebugEntries: DebugLoaderLogEntry[] = new Array(
            loaderClassification.privateLoaders.length,
          );

          await runWithRequestContext(requestContext, async () => {
            await Promise.allSettled(
              loaderClassification.privateLoaders.map(async (loader, idx) => {
                const args = resolveEffectiveLoaderArgs(
                  loader,
                  matchedRoute.params,
                  effectiveSearchParams,
                );
                const cacheKey = buildLoaderCacheKey(loader.id, args);
                const staleTime = loader.options?.staleTime ?? 0;
                let validatedArgs: unknown = args;
                const loaderStart = performance.now();
                let resolvedTags: string[] = [];

                let entryMeta: {
                  data: unknown;
                  etag: string;
                  tags: string[];
                  scope: 'private';
                  serverStaleTime: number;
                  staleTime: number;
                };

                try {
                  validatedArgs = loader.options?.schema ? loader.options.schema.parse(args) : args;
                  const result = await invokeValidatedLoader(loader, validatedArgs);
                  if (isRedirectEnvelope(result) || isNotFoundEnvelope(result)) {
                    entryMeta = {
                      data: normalizeLoaderData(result),
                      etag: '',
                      tags: [],
                      scope: 'private',
                      serverStaleTime: 0,
                      staleTime,
                    };
                  } else {
                    const normalized = normalizeLoaderData(result);
                    const jsonStr = canonicalJson(normalized);
                    const etag = generateWeakEtag(jsonStr);
                    const tags = evaluateLoaderTagsSafe(loader, validatedArgs);
                    resolvedTags = tags;
                    const serverStaleTime =
                      loader.options?.serverStaleTime ?? loader.options?.staleTime ?? 300_000;
                    entryMeta = {
                      data: normalized,
                      etag,
                      tags,
                      scope: 'private',
                      serverStaleTime,
                      staleTime,
                    };
                  }
                } catch (err) {
                  if (isRedirectEnvelope(err) || isNotFoundEnvelope(err)) {
                    entryMeta = {
                      data: normalizeLoaderData(err),
                      etag: '',
                      tags: [],
                      scope: 'private',
                      serverStaleTime: 0,
                      staleTime,
                    };
                  } else {
                    const isProd =
                      typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
                    entryMeta = {
                      data: {
                        $type: 'error',
                        message: isProd
                          ? 'Internal Server Error'
                          : err instanceof Error
                            ? err.message
                            : String(err),
                      },
                      etag: '',
                      tags: [],
                      scope: 'private',
                      serverStaleTime: 0,
                      staleTime,
                    };
                  }
                }

                privateDebugEntries[idx] = {
                  scope: 'private',
                  name: loader.id || loader.name || 'loader',
                  args: validatedArgs as Record<string, unknown>,
                  status: 'MISS',
                  durationMs: performance.now() - loaderStart,
                  tags: resolvedTags,
                };

                const pushScript = generatePushScript(reqNonce, cacheKey, entryMeta);
                enqueueShellChunk(controller, encoder.encode(pushScript));
              }),
            );
          });

          for (const entry of privateDebugEntries) {
            if (entry) {
              debugLoaders.push(entry);
            }
          }

          emitDebugLog({
            kind: 'ssr',
            mode: 'SHELL',
            path: url.pathname,
            shellStatus: cachedShell ? 'HIT' : 'MISS',
            shellDurationMs,
            totalDurationMs: performance.now() - ssrStartTime,
            ttlSeconds:
              shellTtlMs !== undefined ? Math.max(0, Math.round(shellTtlMs / 1000)) : undefined,
            loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
          });

          enqueueShellChunk(
            controller,
            encoder.encode(generatePushScript(reqNonce, '__reknew_stream_end__', true)),
          );
          enqueueShellChunk(controller, suffixBytes);
          if (!shellCancelled) {
            controller.close();
          }
        },
        cancel() {
          shellCancelled = true;
        },
      });

      mergeContextResponseHeaders(headers, requestContext);
      requestContext.markHeadersSent?.();

      return new Response(shellStream, {
        status: 200,
        headers,
      });
    }
  }

  const nonce = generateCspNonce();
  const csp = createCspHeader(nonce, options.cspTemplate);
  const sessionUser = await resolveEffectiveSessionUser(request, options);
  const ssrUserScope = await deriveUserScope({
    request,
    resolveUserScope: options.resolveUserScope,
    sessionUser,
    userScopeSecret: options.userScopeSecret,
  });

  const activeParentCtx = getRequestContext();
  const inheritedPrivateCtx =
    activeParentCtx && activeParentCtx.currentScope !== 'public' ? activeParentCtx : undefined;
  const requestContext = createRequestContext({
    requestId: inheritedPrivateCtx?.requestId ?? nonce,
    currentScope: 'private',
    cookies: options.getCookies ? options.getCookies(request) : {},
    headers: options.getHeaders ? options.getHeaders(request) : request.headers,
    sessionUser,
    locals: inheritedPrivateCtx?.getLocalsMap?.(),
  });

  return runWithRequestContext(requestContext, async () => {
    try {
      const initialCache: Record<
        string,
        {
          data: unknown;
          etag?: string;
          tags?: string[];
          scope?: 'public' | 'private';
          serverStaleTime?: number;
          staleTime?: number;
        }
      > = {};
      const allTags: string[] = [];
      const allStaleTimes: number[] = [];
      let headHtml = '';
      const debugLoaders: DebugLoaderLogEntry[] = [];

      const effectiveMemoryCache = shellCacheMode === 'off' ? undefined : options.serverMemoryCache;

      const hoistedKeys: string[] = [];
      const preParsedRouteLoaders = new Map<
        AnyServerLoader,
        ReturnType<typeof parseLoaderArgsSafe>
      >();
      for (const l of matchedRoute.loaders ?? []) {
        const rawArgs = resolveEffectiveLoaderArgs(l, matchedRoute.params, effectiveSearchParams);
        hoistedKeys.push(buildLoaderCacheKey(l.id, rawArgs));
        const parsed = parseLoaderArgsSafe(l, rawArgs);
        preParsedRouteLoaders.set(l, parsed);
        if (parsed.ok) {
          const validatedKey = buildLoaderCacheKey(l.id, parsed.value);
          if (validatedKey !== hoistedKeys[hoistedKeys.length - 1]) {
            hoistedKeys.push(validatedKey);
          }
        }
      }
      let preParsedHead: ReturnType<typeof parseLoaderArgsSafe> | undefined;
      if (matchedRoute.head?.loader) {
        const headArgs = matchedRoute.head.getArgs
          ? matchedRoute.head.getArgs({
              params: matchedRoute.params,
              searchParams: effectiveSearchParams,
            })
          : undefined;
        hoistedKeys.push(buildLoaderCacheKey(matchedRoute.head.loader.id, headArgs));
        const parsedHead = parseLoaderArgsSafe(matchedRoute.head.loader, headArgs);
        preParsedHead = parsedHead;
        if (parsedHead.ok) {
          const validatedHeadKey = buildLoaderCacheKey(
            matchedRoute.head.loader.id,
            parsedHead.value,
          );
          if (!hoistedKeys.includes(validatedHeadKey)) {
            hoistedKeys.push(validatedHeadKey);
          }
        }
      }
      requestContext.trackHoistedKeys?.(hoistedKeys);

      const resolvedHeadEntries = new Map<
        string,
        | { kind: 'public'; entry: ResolvedPublicLoaderEntry }
        | {
            kind: 'private';
            data: unknown;
            etag: string;
            tags: string[];
            serverStaleTime: number;
            staleTime: number;
            durationMs: number;
          }
      >();

      if (matchedRoute.head) {
        let headLoaderData: unknown;

        if (matchedRoute.head.loader) {
          const loader = matchedRoute.head.loader;
          const args = matchedRoute.head.getArgs
            ? matchedRoute.head.getArgs({
                params: matchedRoute.params,
                searchParams: effectiveSearchParams,
              })
            : undefined;

          const headScope = loader.options?.scope ?? loader.scope;
          if (headScope === 'public') {
            const entry = await resolvePublicLoaderEntry(
              loader,
              args,
              effectiveMemoryCache,
              preParsedHead?.ok ? { value: preParsedHead.value } : undefined,
            );

            if (isRedirectEnvelope(entry)) {
              return new Response(null, {
                status: entry.status ?? 302,
                headers: {
                  Location: entry.location,
                },
              });
            }

            if (isNotFoundEnvelope(entry)) {
              const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
              const layouts =
                matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
              return renderNotFoundHtmlResponse(
                request,
                options,
                notFoundComp,
                layouts,
                undefined,
                matchedRoute.params,
              );
            }

            headLoaderData = entry.data;
            const validatedHeadArgs = entry.validatedArgs;
            const validatedCacheKey = buildLoaderCacheKey(loader.id, validatedHeadArgs);
            resolvedHeadEntries.set(validatedCacheKey, { kind: 'public', entry });
            allTags.push(`__rk_loader:${loader.id}`);
            allTags.push(`__rk_key:${validatedCacheKey}`);
            const rawCacheKey = buildLoaderCacheKey(loader.id, args);
            initialCache[rawCacheKey] = {
              data: entry.data,
              etag: entry.etag,
              tags: entry.tags,
              scope: 'public',
              serverStaleTime: entry.remainingTtlMs,
              staleTime: entry.staleTime,
            };

            for (const tag of entry.tags) {
              allTags.push(tag);
            }
            allStaleTimes.push(entry.remainingTtlMs);
          } else {
            const headPrivStart = performance.now();
            const validatedHeadPrivArgs = preParsedHead?.ok
              ? preParsedHead.value
              : loader.options?.schema
                ? loader.options.schema.parse(args)
                : args;
            const result = await invokeValidatedLoader(loader, validatedHeadPrivArgs);
            const headPrivDuration = performance.now() - headPrivStart;

            if (isRedirectEnvelope(result)) {
              const redirectHeaders = new Headers({ Location: result.location });
              mergeContextResponseHeaders(redirectHeaders, requestContext);
              return new Response(null, {
                status: result.status ?? 302,
                headers: redirectHeaders,
              });
            }

            if (isNotFoundEnvelope(result)) {
              const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
              const layouts =
                matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
              return renderNotFoundHtmlResponse(
                request,
                options,
                notFoundComp,
                layouts,
                requestContext,
                matchedRoute.params,
              );
            }

            const normalizedHeadData = normalizeLoaderData(result);
            headLoaderData = normalizedHeadData;
            const validatedHeadArgs = validatedHeadPrivArgs;
            const validatedCacheKey = buildLoaderCacheKey(loader.id, validatedHeadArgs);
            const rawCacheKey = buildLoaderCacheKey(loader.id, args);
            const headJsonStr = canonicalJson(normalizedHeadData);
            const headEtag = generateWeakEtag(headJsonStr);
            const headTags = evaluateLoaderTagsSafe(loader, validatedHeadArgs);
            const headServerStaleTime =
              loader.options?.serverStaleTime ?? loader.options?.staleTime ?? 300_000;
            const headStaleTime = loader.options?.staleTime ?? 0;

            resolvedHeadEntries.set(validatedCacheKey, {
              kind: 'private',
              data: normalizedHeadData,
              etag: headEtag,
              tags: headTags,
              serverStaleTime: headServerStaleTime,
              staleTime: headStaleTime,
              durationMs: headPrivDuration,
            });
            initialCache[rawCacheKey] = {
              data: normalizedHeadData,
              etag: headEtag,
              tags: headTags,
              scope: 'private',
              serverStaleTime: headServerStaleTime,
              staleTime: headStaleTime,
            };

            for (const tag of headTags) {
              allTags.push(tag);
            }
            allStaleTimes.push(headServerStaleTime);
          }
        }

        const routeHead = matchedRoute.head;
        const isPublicHead =
          !routeHead.loader ||
          (routeHead.loader.options?.scope ?? routeHead.loader.scope) === 'public';
        const headMeta = isPublicHead
          ? await runWithRequestContext(createRequestContext({ currentScope: 'public' }), () =>
              routeHead.resolve({
                data: headLoaderData,
                params: matchedRoute.params,
                searchParams: effectiveSearchParams,
              }),
            )
          : await routeHead.resolve({
              data: headLoaderData,
              params: matchedRoute.params,
              searchParams: effectiveSearchParams,
            });

        headHtml = renderHeadElements(headMeta);
      }

      if (matchedRoute.loaders && matchedRoute.loaders.length > 0) {
        const loaderTasks = await Promise.all(
          matchedRoute.loaders.map(async (loader) => {
            const scope =
              (loader.options?.scope ?? loader.scope) === 'public' ? 'public' : 'private';
            const args = resolveEffectiveLoaderArgs(
              loader,
              matchedRoute.params,
              effectiveSearchParams,
            );
            const preParsed =
              preParsedRouteLoaders.get(loader) ?? parseLoaderArgsSafe(loader, args);
            const validatedArgs = preParsed.value;
            const validatedCacheKey = buildLoaderCacheKey(loader.id, validatedArgs);
            const cacheKey = buildLoaderCacheKey(loader.id, args);
            const headReused = resolvedHeadEntries.get(validatedCacheKey);

            if (headReused) {
              return { loader, scope, args, cacheKey, headReused, result: undefined };
            }

            if (scope === 'public') {
              const entry = await resolvePublicLoaderEntry(
                loader,
                args,
                effectiveMemoryCache,
                preParsed.ok ? { value: validatedArgs } : undefined,
              );
              return { loader, scope, args, cacheKey, validatedCacheKey, entry, result: undefined };
            }

            const privLoaderStart = performance.now();
            const validatedPrivArgs = preParsed.ok
              ? validatedArgs
              : loader.options?.schema
                ? loader.options.schema.parse(args)
                : args;
            const result = await invokeValidatedLoader(loader, validatedPrivArgs);
            const privDuration = performance.now() - privLoaderStart;
            return {
              loader,
              scope,
              args,
              validatedArgs: validatedPrivArgs,
              cacheKey,
              result,
              privDuration,
            };
          }),
        );

        for (const task of loaderTasks) {
          if (task.headReused) {
            continue;
          }
          if (task.scope === 'public' && task.entry) {
            if (isRedirectEnvelope(task.entry)) {
              return new Response(null, {
                status: task.entry.status ?? 302,
                headers: {
                  Location: task.entry.location,
                },
              });
            }
            if (isNotFoundEnvelope(task.entry)) {
              const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
              const layouts =
                matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
              return renderNotFoundHtmlResponse(
                request,
                options,
                notFoundComp,
                layouts,
                undefined,
                matchedRoute.params,
              );
            }
          } else if (task.scope === 'private') {
            if (isRedirectEnvelope(task.result)) {
              const redirectHeaders = new Headers({ Location: task.result.location });
              mergeContextResponseHeaders(redirectHeaders, requestContext);
              return new Response(null, {
                status: task.result.status ?? 302,
                headers: redirectHeaders,
              });
            }
            if (isNotFoundEnvelope(task.result)) {
              const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
              const layouts =
                matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
              return renderNotFoundHtmlResponse(
                request,
                options,
                notFoundComp,
                layouts,
                requestContext,
                matchedRoute.params,
              );
            }
          }
        }

        for (const task of loaderTasks) {
          if (task.headReused) {
            if (task.headReused.kind === 'public') {
              const entry = task.headReused.entry;
              if (!Object.hasOwn(initialCache, task.cacheKey)) {
                initialCache[task.cacheKey] = {
                  data: entry.data,
                  etag: entry.etag,
                  tags: entry.tags,
                  scope: 'public',
                  serverStaleTime: entry.remainingTtlMs,
                  staleTime: entry.staleTime,
                };
              }
              debugLoaders.push({
                scope: 'public',
                name: task.loader.id || task.loader.name || 'loader',
                args: task.args as Record<string, unknown>,
                status: entry.status,
                durationMs: entry.durationMs,
                ttlSeconds: Math.max(0, Math.round(entry.remainingTtlMs / 1000)),
                tags: entry.tags,
              });
            } else {
              if (!Object.hasOwn(initialCache, task.cacheKey)) {
                initialCache[task.cacheKey] = {
                  data: task.headReused.data,
                  etag: task.headReused.etag,
                  tags: task.headReused.tags,
                  scope: 'private',
                  serverStaleTime: task.headReused.serverStaleTime,
                  staleTime: task.headReused.staleTime,
                };
              }
              debugLoaders.push({
                scope: 'private',
                name: task.loader.id || task.loader.name || 'loader',
                args: task.args as Record<string, unknown>,
                status: 'MISS',
                durationMs: task.headReused.durationMs,
                tags: task.headReused.tags,
              });
            }
            continue;
          }

          if (task.scope === 'public' && task.entry) {
            const entry = task.entry as ResolvedPublicLoaderEntry;
            const entryMeta = {
              data: entry.data,
              etag: entry.etag,
              tags: entry.tags,
              scope: 'public' as const,
              serverStaleTime: entry.remainingTtlMs,
              staleTime: entry.staleTime,
            };
            initialCache[task.cacheKey] = entryMeta;

            for (const tag of entry.tags) {
              allTags.push(tag);
            }
            allTags.push(`__rk_loader:${task.loader.id}`);
            allTags.push(`__rk_key:${task.validatedCacheKey}`);
            allStaleTimes.push(entry.remainingTtlMs);

            debugLoaders.push({
              scope: 'public',
              name: task.loader.id || task.loader.name || 'loader',
              args: task.args as Record<string, unknown>,
              status: entry.status,
              durationMs: entry.durationMs,
              ttlSeconds: Math.max(0, Math.round(entry.remainingTtlMs / 1000)),
              tags: entry.tags,
            });
          } else {
            const normalizedResult = normalizeLoaderData(task.result);
            const jsonStr = canonicalJson(normalizedResult);
            const etag = generateWeakEtag(jsonStr);
            const tags = evaluateLoaderTagsSafe(task.loader, task.validatedArgs);
            const serverStaleTime =
              task.loader.options?.serverStaleTime ?? task.loader.options?.staleTime ?? 300_000;
            const staleTime = task.loader.options?.staleTime ?? 0;

            const entryMeta = {
              data: normalizedResult,
              etag,
              tags,
              scope: 'private' as const,
              serverStaleTime,
              staleTime,
            };
            initialCache[task.cacheKey] = entryMeta;

            if (Array.isArray(tags)) {
              for (const tag of tags) {
                allTags.push(tag);
              }
            }
            allStaleTimes.push(serverStaleTime);

            debugLoaders.push({
              scope: 'private',
              name: task.loader.id || task.loader.name || 'loader',
              args: task.args as Record<string, unknown>,
              status: 'MISS',
              durationMs: task.privDuration,
              tags: Array.isArray(tags) ? tags : [],
            });
          }
        }
      }

      const minServerStaleTime = allStaleTimes.length > 0 ? Math.min(...allStaleTimes) : 300_000;
      const combinedTags = Array.from(new Set(allTags));

      const resolvedUnhoistedEntries: Array<{
        key: string;
        entry: {
          data: unknown;
          etag: string;
          tags: string[];
          scope: 'public' | 'private';
          serverStaleTime: number;
          staleTime: number;
        };
      }> = [];

      const serverCache = createDataCache({
        disableGc: true,
        fetcher: async (loaderId, args) => {
          const l = getServerLoaderById(loaderId);
          if (l) {
            const loaderScope = (l.options?.scope ?? l.scope) === 'public' ? 'public' : 'private';
            if (loaderScope === 'public') {
              const entry = await runWithRequestContext(requestContext, () =>
                resolvePublicLoaderEntry(l, args, effectiveMemoryCache),
              );
              if (isRedirectEnvelope(entry) || isNotFoundEnvelope(entry)) {
                return { status: 200, data: entry };
              }
              requestContext.recordExecutedLoader?.({
                loaderId,
                args,
                scope: 'public',
                durationMs: entry.durationMs,
                tags: entry.tags,
                ttlSeconds: Math.max(0, Math.round(entry.remainingTtlMs / 1000)),
                status: entry.status,
              });
              resolvedUnhoistedEntries.push({
                key: `${loaderId}:${canonicalJson(args)}`,
                entry: {
                  data: entry.data,
                  etag: entry.etag,
                  tags: entry.tags,
                  scope: 'public',
                  serverStaleTime: entry.remainingTtlMs,
                  staleTime: entry.staleTime,
                },
              });
              return { status: 200, data: entry.data };
            }

            const validatedUnhoistedArgs = l.options?.schema ? l.options.schema.parse(args) : args;
            const data = await runWithRequestContext(requestContext, () =>
              invokeValidatedLoader(l, validatedUnhoistedArgs),
            );
            const normalized = normalizeLoaderData(data);
            const etag = generateWeakEtag(canonicalJson(normalized));
            const tags = evaluateLoaderTagsSafe(l, validatedUnhoistedArgs);
            const serverStaleTime = l.options?.serverStaleTime ?? l.options?.staleTime ?? 300_000;
            const staleTime = l.options?.staleTime ?? 0;
            resolvedUnhoistedEntries.push({
              key: `${loaderId}:${canonicalJson(args)}`,
              entry: {
                data: normalized,
                etag,
                tags,
                scope: 'private',
                serverStaleTime,
                staleTime,
              },
            });
            return {
              status: 200,
              data: normalized,
            };
          }
          return { status: 404 };
        },
      });

      const appTree = React.createElement(
        DataCacheProvider,
        { initialData: initialCache, cache: serverCache },
        React.createElement(RouterRoot, {
          manifest: options.manifest,
          initialPath: `${url.pathname}${routerInitialSearch}`,
        }),
      );

      let streamCancelled = false;
      let hadRenderError = false;
      let ssrControlError: RedirectEnvelope | NotFoundEnvelope | null = null;
      const renderAbortController = new AbortController();
      const reactStream = await renderToReadableStream(appTree, {
        bootstrapModules: options.bootstrapModules,
        nonce,
        signal: renderAbortController.signal,
        onError(error) {
          if (streamCancelled) {
            return;
          }
          if (isRedirectEnvelope(error) || isNotFoundEnvelope(error)) {
            if (!ssrControlError) {
              ssrControlError = error;
            }
            return;
          }
          hadRenderError = true;
          console.error(error);
        },
      });

      const respondForSsrControlError = async (
        controlErr: RedirectEnvelope | NotFoundEnvelope,
      ): Promise<Response> => {
        if (isRedirectEnvelope(controlErr)) {
          const redirectHeaders = new Headers({ Location: controlErr.location });
          mergeContextResponseHeaders(redirectHeaders, requestContext);
          return new Response(null, {
            status: controlErr.status ?? 302,
            headers: redirectHeaders,
          });
        }
        const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
        const layouts = matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
        return renderNotFoundHtmlResponse(
          request,
          options,
          notFoundComp,
          layouts,
          requestContext,
          matchedRoute.params,
        );
      };

      if (ssrControlError) {
        streamCancelled = true;
        renderAbortController.abort();
        await reactStream.cancel().catch(() => {});
        return respondForSsrControlError(ssrControlError);
      }

      const earlyHeadHtml = generateEarlyHeadHtml({
        nonce,
        headHtml,
        stylesheets: options.stylesheets,
        lang: options.lang,
        rootId: options.rootId,
      });

      const initialCacheJson = safeJsonSerialize({
        ...initialCache,
        ...(!isPurePublic ? { userScope: ssrUserScope } : {}),
        ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
      });
      const cacheScriptTag = `<script type="application/json" id="__REKNEW_CACHE__">${initialCacheJson}</script>`;
      const rootDivIdx = earlyHeadHtml.lastIndexOf('<div id="');
      const streamHeadHtml =
        rootDivIdx !== -1
          ? `${earlyHeadHtml.slice(0, rootDivIdx)}${cacheScriptTag}\n  ${earlyHeadHtml.slice(rootDivIdx)}`
          : `${earlyHeadHtml}${cacheScriptTag}`;

      if (isPurePublic && isGetOrHead && shellCacheMode !== 'off' && minServerStaleTime > 0) {
        const reader = reactStream.getReader();
        const decoder = new TextDecoder();
        let reactHtml = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value) {
            reactHtml += decoder.decode(value, { stream: true });
          }
        }
        reactHtml += decoder.decode();

        if (ssrControlError) {
          return respondForSsrControlError(ssrControlError);
        }

        const executedDuringRender = requestContext.getExecutedLoaders?.() ?? [];
        const hasUnhoistedNonPublicOrUntracked =
          executedDuringRender.some((item) => item.scope === 'private' || item.isUnhoisted) ||
          resolvedUnhoistedEntries.length > 0;
        const effectiveIsPurePublic = isPurePublic && !hasUnhoistedNonPublicOrUntracked;
        const fullHtml = effectiveIsPurePublic
          ? `${streamHeadHtml}${reactHtml}</div>\n</body>\n</html>`
          : `${streamHeadHtml}${reactHtml}</div>\n${generatePushScript(nonce, '__reknew_userScope__', ssrUserScope)}${resolvedUnhoistedEntries.map((item) => generatePushScript(nonce, item.key, item.entry)).join('')}</body>\n</html>`;

        const headers = new Headers();
        headers.set('Content-Type', 'text/html; charset=utf-8');
        headers.set('Content-Security-Policy', csp);

        if (effectiveIsPurePublic && !hadRenderError) {
          const etag = generateWeakEtag(
            fullHtml.replaceAll(`nonce="${nonce}"`, 'nonce="__REKNEW_NONCE__etag__"'),
          );

          if (options.serverMemoryCache) {
            const nonceSentinel = createNonceSentinel();
            const htmlTemplate = fullHtml.replaceAll(
              `nonce="${nonce}"`,
              `nonce="${nonceSentinel}"`,
            );
            await options.serverMemoryCache.set(cacheKey, {
              jsonPayload: serializeCachedHtmlTemplate(nonceSentinel, htmlTemplate),
              etag,
              tags: combinedTags,
              createdAt: Date.now(),
              ttlMs: minServerStaleTime,
            });
          }

          headers.set('ETag', etag);
          headers.set(
            'Cache-Control',
            `public, max-age=0, s-maxage=${Math.max(0, Math.round(minServerStaleTime / 1000))}, stale-while-revalidate=60`,
          );
          const publicCombinedTags = filterPublicCacheTags(combinedTags);
          if (publicCombinedTags.length > 0) {
            headers.set('Cache-Tag', publicCombinedTags.join(', '));
          }

          const ifNoneMatch = request.headers.get('if-none-match');
          if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, etag)) {
            emitDebugLog({
              kind: 'ssr',
              mode: 'STATIC',
              path: url.pathname,
              status: 'MISS',
              durationMs: performance.now() - ssrStartTime,
              ttlSeconds: Math.max(0, Math.round(minServerStaleTime / 1000)),
              loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
            });
            return new Response(null, { status: 304, headers });
          }
        } else {
          headers.set('Cache-Control', 'private, no-store, no-cache');
          mergeContextResponseHeaders(headers, requestContext);
        }

        if (request.method === 'HEAD') {
          return new Response(null, { status: 200, headers });
        }

        if (requestContext.getExecutedLoaders) {
          const unhoisted = requestContext.getExecutedLoaders().filter((l) => l.isUnhoisted);
          for (const item of unhoisted) {
            debugLoaders.push({
              scope: item.scope,
              name: item.loaderId,
              args:
                typeof item.args === 'object' && item.args !== null
                  ? (item.args as Record<string, unknown>)
                  : {},
              status: item.status,
              durationMs: item.durationMs,
              tags: item.tags,
              ttlSeconds: item.ttlSeconds,
              waterfall: 'unhoisted',
            });
          }
        }

        const totalDurationMs = performance.now() - ssrStartTime;
        emitDebugLog({
          kind: 'ssr',
          mode: effectiveIsPurePublic ? 'STATIC' : 'DYNAMIC',
          path: url.pathname,
          status: effectiveIsPurePublic ? 'MISS' : undefined,
          durationMs: totalDurationMs,
          ttlSeconds: effectiveIsPurePublic
            ? Math.max(0, Math.round(minServerStaleTime / 1000))
            : undefined,
          loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
        });

        return new Response(fullHtml, {
          status: 200,
          headers,
        });
      }

      const headers = new Headers();
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', csp);
      headers.set('Cache-Control', PERSONALIZED_HTML_CACHE_CONTROL);
      if (!loaderClassification.isPurePublic) {
        mergeContextResponseHeaders(headers, requestContext);
      }

      if (request.method === 'HEAD') {
        streamCancelled = true;
        await reactStream.cancel();
        emitDebugLog({
          kind: 'ssr',
          mode: loaderClassification.isPurePublic ? 'STATIC' : 'DYNAMIC',
          path: url.pathname,
          status: loaderClassification.isPurePublic ? 'MISS' : undefined,
          durationMs: performance.now() - ssrStartTime,
          ttlSeconds: loaderClassification.isPurePublic
            ? Math.max(0, Math.round(minServerStaleTime / 1000))
            : undefined,
          loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
        });
        return new Response(null, {
          status: 200,
          headers,
        });
      }

      const encoder = new TextEncoder();
      const earlyHeadBytes = encoder.encode(streamHeadHtml);
      const rootCloseBytes = encoder.encode('</div>\n');
      const docCloseBytes = encoder.encode('</body>\n</html>');

      let streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      const enqueueCombined = (
        controller: ReadableStreamDefaultController<Uint8Array>,
        chunk: Uint8Array,
      ): void => {
        if (streamCancelled) {
          return;
        }
        try {
          controller.enqueue(chunk);
        } catch {
          streamCancelled = true;
        }
      };
      const combinedStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          enqueueCombined(controller, earlyHeadBytes);

          const reader = reactStream.getReader();
          streamReader = reader;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              if (value) {
                enqueueCombined(controller, value);
              }
            }
          } finally {
            reader.releaseLock();
            streamReader = null;
          }

          if (streamCancelled) {
            return;
          }

          enqueueCombined(controller, rootCloseBytes);

          const hasUnhoistedPrivate =
            resolvedUnhoistedEntries.some((item) => item.entry.scope === 'private') ||
            (requestContext.getExecutedLoaders?.() ?? []).some((item) => item.scope === 'private');
          if (isPurePublic && hasUnhoistedPrivate) {
            enqueueCombined(
              controller,
              encoder.encode(generatePushScript(nonce, '__reknew_userScope__', ssrUserScope)),
            );
          }

          for (const item of resolvedUnhoistedEntries) {
            enqueueCombined(
              controller,
              encoder.encode(generatePushScript(nonce, item.key, item.entry)),
            );
          }

          if (requestContext.getExecutedLoaders) {
            const unhoisted = requestContext.getExecutedLoaders().filter((l) => l.isUnhoisted);
            for (const item of unhoisted) {
              debugLoaders.push({
                scope: item.scope,
                name: item.loaderId,
                args:
                  typeof item.args === 'object' && item.args !== null
                    ? (item.args as Record<string, unknown>)
                    : {},
                status: item.status,
                durationMs: item.durationMs,
                tags: item.tags,
                ttlSeconds: item.ttlSeconds,
                waterfall: 'unhoisted',
              });
            }
          }

          emitDebugLog({
            kind: 'ssr',
            mode: loaderClassification.isPurePublic ? 'STATIC' : 'DYNAMIC',
            path: url.pathname,
            status: loaderClassification.isPurePublic ? 'MISS' : undefined,
            durationMs: performance.now() - ssrStartTime,
            ttlSeconds: loaderClassification.isPurePublic
              ? Math.max(0, Math.round(minServerStaleTime / 1000))
              : undefined,
            loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
          });

          enqueueCombined(controller, docCloseBytes);
          if (!streamCancelled) {
            controller.close();
          }
        },
        async cancel(reason) {
          streamCancelled = true;
          renderAbortController.abort(reason);
          if (streamReader) {
            await streamReader.cancel(reason).catch(() => {});
          } else {
            await reactStream.cancel(reason).catch(() => {});
          }
        },
      });

      requestContext.markHeadersSent?.();
      return new Response(combinedStream, {
        status: 200,
        headers,
      });
    } catch (error: unknown) {
      if (isRedirectEnvelope(error)) {
        const redirectHeaders = new Headers({ Location: error.location });
        mergeContextResponseHeaders(redirectHeaders, requestContext);
        return new Response(null, {
          status: error.status ?? 302,
          headers: redirectHeaders,
        });
      }

      if (isNotFoundEnvelope(error)) {
        const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
        const layouts = matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
        return renderNotFoundHtmlResponse(
          request,
          options,
          notFoundComp,
          layouts,
          requestContext,
          matchedRoute.params,
        );
      }

      throw error;
    }
  });
}
