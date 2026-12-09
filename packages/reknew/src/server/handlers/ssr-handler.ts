import React from 'react';
import { renderToReadableStream } from 'react-dom/server';
import { DataCacheProvider, RouterRoot } from 'reknew';
import {
  canonicalJson,
  normalizeLoaderData,
  safeJsonSerialize,
} from '../../runtime/cache/canonical-json';
import { createDataCache } from '../../runtime/cache/data-cache';
import { getRouteHeads, mergeHeadMetadata, renderHeadElements } from '../../runtime/react/head';
import { isNotFoundEnvelope, isRedirectEnvelope } from '../../shared/envelopes';
import type {
  AnyServerLoader,
  CspDirectives,
  DebugLoaderLogEntry,
  DebugLogEvent,
  DebugSsrLogEvent,
  DocumentShellConfig,
  HeadMetadata,
  NotFoundEnvelope,
  PlatformAdapter,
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
  runWithRequestContext,
} from '../request-context';
import { deriveUserScope } from '../user-scope';
import {
  buildCspHeader,
  generateCspNonce,
  generateEarlyHeadHtml,
  generatePushScript,
} from './early-head';
import {
  applyPublicCacheHeaders,
  buildCanonicalSearchSuffix,
  createNonceSentinel,
  filterPublicCacheTags,
  hydrateCachedHtmlTemplate,
  injectCacheScriptIntoEarlyHead,
  PERSONALIZED_HTML_CACHE_CONTROL,
  serializeCachedHtmlTemplate,
} from './ssr/html-document';
import { renderNotFoundHtmlResponse } from './ssr/render-not-found';
import {
  buildEffectiveMatchedRoute,
  classifyRouteLoaders,
  isPurePublicRoute,
  type ResolvedPublicLoaderEntry,
  resolveEffectiveLoaderArgs,
  resolveEffectiveSessionUser,
  resolvePublicLoaderEntry,
} from './ssr/resolve-loaders';

export interface SsrHandlerOptions {
  manifest: RouteManifest;
  buildId?: string;
  bootstrapModules?: string[];
  stylesheets?: string[];
  lang?: string;
  rootId?: string;
  cspTemplate?: string;
  cspDirectives?: CspDirectives;
  document?: DocumentShellConfig;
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
  /** Default CDN stale-while-revalidate window in milliseconds for STATIC SSR HTML. Default: 60000. */
  staleWhileRevalidateMs?: number;
  platform?: PlatformAdapter;
  debug?: boolean | ReknewDebugOptions;
  onLog?: (event: DebugLogEvent) => void;
}

function resolveStaticSwrSeconds(
  matchedRoute: NonNullable<ReturnType<RouteManifest['match']>>,
  defaultSwrMs?: number,
): number {
  const swrTimes: number[] = [];
  for (const loader of matchedRoute.loaders ?? []) {
    const scope = loader.options?.scope ?? loader.scope;
    const swr = (loader.options as { serverSwrTime?: number } | undefined)?.serverSwrTime;
    if (scope !== 'private' && typeof swr === 'number') {
      swrTimes.push(swr);
    }
  }
  for (const headDef of getRouteHeads(matchedRoute)) {
    if (headDef.loader) {
      const headScope = headDef.loader.options?.scope ?? headDef.loader.scope;
      const headSwr = (headDef.loader.options as { serverSwrTime?: number } | undefined)
        ?.serverSwrTime;
      if (headScope !== 'private' && typeof headSwr === 'number') {
        swrTimes.push(headSwr);
      }
    }
  }
  const effectiveSwrMs = swrTimes.length > 0 ? Math.min(...swrTimes) : (defaultSwrMs ?? 60_000);
  return Math.max(0, Math.floor(effectiveSwrMs / 1000));
}

function renderMatchedRouteNotFound(
  request: Request,
  options: SsrHandlerOptions,
  matchedRoute: NonNullable<ReturnType<RouteManifest['match']>>,
  requestContext?: ReturnType<typeof createRequestContext>,
): Promise<Response> {
  const notFoundComp = matchedRoute.notFound ?? options.manifest.notFound;
  const resolvedNotFoundHead = matchedRoute.notFound
    ? (matchedRoute.notFoundHead ?? options.manifest.notFoundHead)
    : options.manifest.notFoundHead;
  const layouts = matchedRoute.layouts ?? (matchedRoute.layout ? [matchedRoute.layout] : []);
  const resolvedLayoutHeads =
    matchedRoute.layoutHeads && matchedRoute.layoutHeads.length > 0
      ? matchedRoute.layoutHeads
      : options.manifest.rootLayoutHead
        ? [options.manifest.rootLayoutHead]
        : [];
  return renderNotFoundHtmlResponse(
    request,
    options,
    notFoundComp,
    layouts,
    requestContext,
    matchedRoute.params,
    resolvedNotFoundHead,
    resolvedLayoutHeads,
  );
}

function isRouteBoundaryErrorInfo(errorInfo?: { componentStack?: string | null }): boolean {
  const stack = errorInfo?.componentStack;
  if (!stack) {
    return false;
  }
  const lines = stack
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const firstSuspenseIdx = lines.findIndex((line) => line.startsWith('at Suspense'));
  if (firstSuspenseIdx === -1) {
    return true;
  }
  const parentAfterSuspense = lines[firstSuspenseIdx + 1] ?? '';
  return parentAfterSuspense.startsWith('at RouteErrorBoundary');
}

async function renderRouteErrorHtmlResponse(
  request: Request,
  options: SsrHandlerOptions,
  // biome-ignore lint/suspicious/noExplicitAny: dynamic error component
  ErrorComp: React.ComponentType<any> | undefined,
  error: unknown,
  requestContext: ReturnType<typeof createRequestContext>,
  nonce: string,
  csp: string,
): Promise<Response> {
  const errorHeaders = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'private, no-store, no-cache',
    'Content-Security-Policy': csp,
  });
  mergeContextResponseHeaders(errorHeaders, requestContext);
  if (request.method === 'HEAD') {
    return new Response(null, { status: 500, headers: errorHeaders });
  }
  try {
    const reqUrl = new URL(request.url);
    const initialPath = `${reqUrl.pathname}${reqUrl.search}`;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorElement = ErrorComp
      ? React.createElement(ErrorComp, { error, reset: () => {} })
      : React.createElement('div', null, `Error: ${errorMessage}`);
    const errorTree = React.createElement(
      DataCacheProvider,
      { cache: createDataCache({ disableGc: true }) },
      React.createElement(RouterRoot, { initialPath }, errorElement),
    );
    const errorStream = await renderToReadableStream(errorTree, {
      bootstrapModules: options.bootstrapModules,
      nonce,
    });
    await errorStream.allReady;
    const reader = errorStream.getReader();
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
    const errorEarlyHead = generateEarlyHeadHtml({
      nonce,
      headHtml: '<meta name="robots" content="noindex"/>',
      stylesheets: options.stylesheets,
      lang: options.lang,
      rootId: options.rootId,
      htmlAttributes: options.document?.htmlAttributes,
      bodyAttributes: options.document?.bodyAttributes,
    });
    const initialCacheJson = safeJsonSerialize({
      ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
    });
    const cacheScriptTag = `<script type="application/json" id="__REKNEW_CACHE__">${initialCacheJson}</script>`;
    const streamHeadHtml = injectCacheScriptIntoEarlyHead(errorEarlyHead, cacheScriptTag);
    return new Response(`${streamHeadHtml}${reactHtml}</div>\n</body>\n</html>`, {
      status: 500,
      headers: errorHeaders,
    });
  } catch {
    return new Response('Internal Server Error', {
      status: 500,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'private, no-store, no-cache',
      },
    });
  }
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
    return renderNotFoundHtmlResponse(
      request,
      options,
      options.manifest.notFound,
      [options.manifest.rootLayout],
      undefined,
      {},
      options.manifest.notFoundHead,
      options.manifest.rootLayoutHead ? [options.manifest.rootLayoutHead] : [],
    );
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
  const staticSwrSeconds = resolveStaticSwrSeconds(matchedRoute, options.staleWhileRevalidateMs);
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
        applyPublicCacheHeaders(headers, {
          sMaxAgeSeconds: ttlSeconds,
          swrSeconds: staticSwrSeconds,
          tags: filterPublicCacheTags(cached.tags),
          platform: options.platform,
        });
        return new Response(null, { status: 304, headers });
      }

      const reqNonce = generateCspNonce();
      const reqCsp = buildCspHeader(reqNonce, {
        template: options.cspTemplate,
        directives: options.cspDirectives,
      });
      const html = hydrateCachedHtmlTemplate(cached.jsonPayload, reqNonce);

      const headers = new Headers();
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', reqCsp);
      headers.set('ETag', cached.etag);
      applyPublicCacheHeaders(headers, {
        sMaxAgeSeconds: ttlSeconds,
        swrSeconds: staticSwrSeconds,
        tags: filterPublicCacheTags(cached.tags),
        platform: options.platform,
      });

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
      const placeholderNonce = createNonceSentinel();
      const shellRouteHeads = getRouteHeads(matchedRoute);
      if (shellRouteHeads.length > 0) {
        const shellHeadMetas: HeadMetadata[] = [];
        for (const headDef of shellRouteHeads) {
          let headLoaderData: unknown;

          if (headDef.loader) {
            const headScope = headDef.loader.options?.scope ?? headDef.loader.scope;
            if (headScope === 'public') {
              const loader = headDef.loader;
              const args = headDef.getArgs
                ? headDef.getArgs({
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
                return renderMatchedRouteNotFound(request, options, matchedRoute);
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
            const headMeta = await runWithRequestContext(publicShellCtx, () =>
              headDef.resolve({
                data: headLoaderData,
                params: matchedRoute.params,
                searchParams: effectiveSearchParams,
              }),
            );
            shellHeadMetas.push(headMeta);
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
              return renderMatchedRouteNotFound(request, options, matchedRoute);
            }
            throw err;
          }
        }
        headHtml = renderHeadElements(mergeHeadMetadata(shellHeadMetas), {
          nonce: placeholderNonce,
        });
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
          return renderMatchedRouteNotFound(request, options, matchedRoute);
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
          htmlAttributes: options.document?.htmlAttributes,
          bodyAttributes: options.document?.bodyAttributes,
        });

        const shellCacheJson = safeJsonSerialize({
          ...publicCache,
          ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
        });
        const shellCacheTag = `<script nonce="${placeholderNonce}">window.__REKNEW_SHELL__ = true;</script>\n  <script type="application/json" id="__REKNEW_CACHE__">${shellCacheJson}</script>`;
        const shellHeadWithCache = injectCacheScriptIntoEarlyHead(earlyHeadHtml, shellCacheTag);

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
      const reqCsp = buildCspHeader(reqNonce, {
        template: options.cspTemplate,
        directives: options.cspDirectives,
      });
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
  const csp = buildCspHeader(nonce, {
    template: options.cspTemplate,
    directives: options.cspDirectives,
  });
  const activeParentCtx = getRequestContext();
  const inheritedPrivateCtx =
    activeParentCtx && activeParentCtx.currentScope !== 'public' ? activeParentCtx : undefined;
  const sessionUser = isPurePublic
    ? undefined
    : await resolveEffectiveSessionUser(request, options);
  let cachedSsrUserScope: string | undefined = isPurePublic
    ? undefined
    : await deriveUserScope({
        request,
        resolveUserScope: options.resolveUserScope,
        sessionUser,
        userScopeSecret: options.userScopeSecret,
      });
  const resolveLazySsrUserScope = async (): Promise<string> => {
    if (cachedSsrUserScope !== undefined) {
      return cachedSsrUserScope;
    }
    const lazyUser = requestContext.resolveSessionUserAsync
      ? await requestContext.resolveSessionUserAsync()
      : await resolveEffectiveSessionUser(request, options);
    cachedSsrUserScope = await deriveUserScope({
      request,
      resolveUserScope: options.resolveUserScope,
      sessionUser: lazyUser,
      userScopeSecret: options.userScopeSecret,
    });
    return cachedSsrUserScope;
  };
  const requestContext = createRequestContext({
    requestId: inheritedPrivateCtx?.requestId ?? nonce,
    currentScope: 'private',
    cookies: options.getCookies ? options.getCookies(request) : {},
    headers: options.getHeaders ? options.getHeaders(request) : request.headers,
    ...(isPurePublic
      ? {
          resolveSessionUser: async () => {
            if (inheritedPrivateCtx?.hasExplicitSessionUser?.()) {
              return inheritedPrivateCtx.getSessionUser();
            }
            if (inheritedPrivateCtx?.resolveSessionUserAsync) {
              return await inheritedPrivateCtx.resolveSessionUserAsync();
            }
            return options.getSessionUser ? await options.getSessionUser(request) : undefined;
          },
        }
      : { sessionUser }),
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
      const mainRouteHeads = getRouteHeads(matchedRoute);
      const preParsedHeadByDef = new Map<
        (typeof mainRouteHeads)[number],
        ReturnType<typeof parseLoaderArgsSafe>
      >();
      for (const headDef of mainRouteHeads) {
        if (headDef.loader) {
          const headArgs = headDef.getArgs
            ? headDef.getArgs({
                params: matchedRoute.params,
                searchParams: effectiveSearchParams,
              })
            : undefined;
          hoistedKeys.push(buildLoaderCacheKey(headDef.loader.id, headArgs));
          const parsedHead = parseLoaderArgsSafe(headDef.loader, headArgs);
          preParsedHeadByDef.set(headDef, parsedHead);
          if (parsedHead.ok) {
            const validatedHeadKey = buildLoaderCacheKey(headDef.loader.id, parsedHead.value);
            if (!hoistedKeys.includes(validatedHeadKey)) {
              hoistedKeys.push(validatedHeadKey);
            }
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

      if (mainRouteHeads.length > 0) {
        const resolvedHeadMetas: HeadMetadata[] = [];
        for (const headDef of mainRouteHeads) {
          let headLoaderData: unknown;
          const preParsedHead = preParsedHeadByDef.get(headDef);

          if (headDef.loader) {
            const loader = headDef.loader;
            const args = headDef.getArgs
              ? headDef.getArgs({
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
                return renderMatchedRouteNotFound(request, options, matchedRoute);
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
                return renderMatchedRouteNotFound(request, options, matchedRoute, requestContext);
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

          const isPublicHead =
            !headDef.loader || (headDef.loader.options?.scope ?? headDef.loader.scope) === 'public';
          const headMeta = isPublicHead
            ? await runWithRequestContext(createRequestContext({ currentScope: 'public' }), () =>
                headDef.resolve({
                  data: headLoaderData,
                  params: matchedRoute.params,
                  searchParams: effectiveSearchParams,
                }),
              )
            : await headDef.resolve({
                data: headLoaderData,
                params: matchedRoute.params,
                searchParams: effectiveSearchParams,
              });
          resolvedHeadMetas.push(headMeta);
        }

        headHtml = renderHeadElements(mergeHeadMetadata(resolvedHeadMetas), { nonce });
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
              return renderMatchedRouteNotFound(request, options, matchedRoute);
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
              return renderMatchedRouteNotFound(request, options, matchedRoute, requestContext);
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

            await requestContext.resolveSessionUserAsync?.();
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

      let streamCancelled = false;
      let hadRenderError = false;
      let hadRouteBoundaryError = false;
      let ssrFatalBoundaryError: unknown = null;
      let hasFatalBoundaryError = false;
      const appTree = React.createElement(
        DataCacheProvider,
        { initialData: initialCache, cache: serverCache },
        React.createElement(RouterRoot, {
          manifest: options.manifest,
          initialPath: `${url.pathname}${routerInitialSearch}`,
          onRouteError: (error) => {
            if (!hasFatalBoundaryError) {
              hasFatalBoundaryError = true;
              hadRouteBoundaryError = true;
              ssrFatalBoundaryError = error;
            }
          },
        }),
      );

      let ssrControlError: RedirectEnvelope | NotFoundEnvelope | null = null;
      const renderAbortController = new AbortController();
      const reactStream = await renderToReadableStream(appTree, {
        bootstrapModules: options.bootstrapModules,
        nonce,
        signal: renderAbortController.signal,
        onError(error, errorInfo) {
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
          if (!hasFatalBoundaryError && isRouteBoundaryErrorInfo(errorInfo)) {
            hasFatalBoundaryError = true;
            hadRouteBoundaryError = true;
            ssrFatalBoundaryError = error;
          }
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
        return renderMatchedRouteNotFound(request, options, matchedRoute, requestContext);
      };

      if (ssrControlError) {
        streamCancelled = true;
        renderAbortController.abort();
        await reactStream.cancel().catch(() => {});
        return respondForSsrControlError(ssrControlError);
      }

      if (hasFatalBoundaryError) {
        streamCancelled = true;
        renderAbortController.abort();
        await reactStream.cancel().catch(() => {});
        return renderRouteErrorHtmlResponse(
          request,
          options,
          matchedRoute.error ?? options.manifest.error,
          ssrFatalBoundaryError,
          requestContext,
          nonce,
          csp,
        );
      }

      const earlyHeadHtml = generateEarlyHeadHtml({
        nonce,
        headHtml,
        stylesheets: options.stylesheets,
        lang: options.lang,
        rootId: options.rootId,
        htmlAttributes: options.document?.htmlAttributes,
        bodyAttributes: options.document?.bodyAttributes,
      });

      const initialCacheJson = safeJsonSerialize({
        ...initialCache,
        ...(!isPurePublic ? { userScope: cachedSsrUserScope } : {}),
        ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
      });
      const cacheScriptTag = `<script type="application/json" id="__REKNEW_CACHE__">${initialCacheJson}</script>`;
      const streamHeadHtml = injectCacheScriptIntoEarlyHead(earlyHeadHtml, cacheScriptTag);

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
        const lazyStaticUserScope = effectiveIsPurePublic
          ? undefined
          : await resolveLazySsrUserScope();
        const fullHtml = effectiveIsPurePublic
          ? `${streamHeadHtml}${reactHtml}</div>\n</body>\n</html>`
          : `${streamHeadHtml}${reactHtml}</div>\n${generatePushScript(nonce, '__reknew_userScope__', lazyStaticUserScope)}${resolvedUnhoistedEntries.map((item) => generatePushScript(nonce, item.key, item.entry)).join('')}</body>\n</html>`;

        const headers = new Headers();
        headers.set('Content-Type', 'text/html; charset=utf-8');
        headers.set('Content-Security-Policy', csp);

        if (effectiveIsPurePublic && !hadRenderError && !hadRouteBoundaryError) {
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
          applyPublicCacheHeaders(headers, {
            sMaxAgeSeconds: Math.max(0, Math.round(minServerStaleTime / 1000)),
            swrSeconds: staticSwrSeconds,
            tags: filterPublicCacheTags(combinedTags),
            platform: options.platform,
          });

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
          return new Response(null, { status: hadRouteBoundaryError ? 500 : 200, headers });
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
          status: hadRouteBoundaryError ? 500 : 200,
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
          status: hadRouteBoundaryError ? 500 : 200,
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
            const finalUserScope = await resolveLazySsrUserScope();
            enqueueCombined(
              controller,
              encoder.encode(generatePushScript(nonce, '__reknew_userScope__', finalUserScope)),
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
        status: hadRouteBoundaryError ? 500 : 200,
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
        return renderMatchedRouteNotFound(request, options, matchedRoute, requestContext);
      }

      const ErrorComp = matchedRoute.error ?? options.manifest.error;
      if (ErrorComp) {
        return renderRouteErrorHtmlResponse(
          request,
          options,
          ErrorComp,
          error,
          requestContext,
          nonce,
          csp,
        );
      }

      throw error;
    }
  });
}
