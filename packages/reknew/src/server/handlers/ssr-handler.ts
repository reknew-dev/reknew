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
  MatchedRoute,
  NotFoundEnvelope,
  RedirectEnvelope,
  ReknewDebugOptions,
  RouteManifest,
} from '../../types';
import { createDebugLogger } from '../debug-logger';
import { generateWeakEtag, matchesIfNoneMatch } from '../etag';
import { getServerLoaderById } from '../loader-action';
import type { ServerMemoryCache } from '../memory-cache';
import { createRequestContext, runWithRequestContext } from '../request-context';
import {
  createCspHeader,
  generateClosingHtml,
  generateCspNonce,
  generateEarlyHeadHtml,
  generatePushScript,
} from './early-head';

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

function replaceNonceSentinelAttributes(html: string, nonce: string): string {
  return html.replace(/nonce="__REKNEW_NONCE__(?:[0-9a-f]{32}__)?"/g, `nonce="${nonce}"`);
}

export interface SsrHandlerOptions {
  manifest: RouteManifest;
  buildId?: string;
  bootstrapModules?: string[];
  lang?: string;
  rootId?: string;
  cspTemplate?: string;
  getCookies?: (req: Request) => Record<string, string>;
  getHeaders?: (req: Request) => Headers;
  getSessionUser?: (req: Request) => Promise<unknown> | unknown;
  resolveUserScope?: (req: Request) => Promise<string> | string;
  userScopeSecret?: string;
  serverMemoryCache?: ServerMemoryCache;
  disableHtmlCache?: boolean;
  disablePpr?: boolean;
  debug?: boolean | ReknewDebugOptions;
  onLog?: (event: DebugLogEvent) => void;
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

async function computeUserScopeHmac(userId: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(userId));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function resolveSsrUserScope(
  request: Request,
  options: SsrHandlerOptions,
  sessionUser?: unknown,
): Promise<string> {
  if (options.resolveUserScope) {
    return await options.resolveUserScope(request);
  }
  if (sessionUser !== undefined && sessionUser !== null && options.userScopeSecret) {
    const userId =
      typeof sessionUser === 'object' && 'id' in sessionUser
        ? String((sessionUser as { id: unknown }).id)
        : String(sessionUser);
    if (userId.length > 0) {
      return `hmac_${await computeUserScopeHmac(userId, options.userScopeSecret)}`;
    }
  }
  return 'guest';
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
    publicLoaders.length > 0 && privateLoaders.length > 0 && headLoaderScope !== 'private';

  return { isPurePublic, isMixed, publicLoaders, privateLoaders };
}

interface ResolvedPublicLoaderEntry {
  data: unknown;
  etag: string;
  tags: string[];
  serverStaleTime: number;
  staleTime: number;
  remainingTtlMs: number;
  status: 'HIT' | 'MISS';
  durationMs: number;
}

async function resolvePublicLoaderEntry(
  loader: AnyServerLoader,
  args: unknown,
  memoryCache?: ServerMemoryCache,
): Promise<ResolvedPublicLoaderEntry | RedirectEnvelope | NotFoundEnvelope> {
  const cacheKey = `${loader.id}:${canonicalJson(args)}`;
  const serverStaleTime = loader.options?.serverStaleTime ?? 300_000;
  const staleTime = loader.options?.staleTime ?? 0;
  const now = Date.now();
  const start = performance.now();

  if (memoryCache && serverStaleTime > 0) {
    const cached = await memoryCache.get(cacheKey);
    if (cached) {
      const remainingTtlMs = Math.max(0, cached.createdAt + cached.ttlMs - now);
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

      return {
        data,
        etag: cached.etag,
        tags: cached.tags,
        serverStaleTime,
        staleTime,
        remainingTtlMs,
        status: 'HIT',
        durationMs: performance.now() - start,
      };
    }
  }

  let result: unknown;
  try {
    result = await loader(args);
  } catch (err) {
    if (isRedirectEnvelope(err) || isNotFoundEnvelope(err)) {
      return err;
    }
    throw err;
  }
  const durationMs = performance.now() - start;
  if (isRedirectEnvelope(result) || isNotFoundEnvelope(result)) {
    return result;
  }

  const normalizedResult = normalizeLoaderData(result);
  const jsonStr = canonicalJson(normalizedResult);
  const etag = generateWeakEtag(jsonStr);
  const tags = loader.options?.cacheTag ? loader.options.cacheTag(args) : [];
  const normalizedTags = Array.isArray(tags) ? tags : [];

  if (memoryCache && serverStaleTime > 0) {
    await memoryCache.set(cacheKey, {
      jsonPayload: JSON.stringify({
        data: normalizedResult,
        etag,
        tags: normalizedTags,
        serverStaleTime,
      }),
      etag,
      tags: normalizedTags,
      createdAt: now,
      ttlMs: serverStaleTime,
    });
  }

  return {
    data: normalizedResult,
    etag,
    tags: normalizedTags,
    serverStaleTime,
    staleTime,
    remainingTtlMs: serverStaleTime,
    status: 'MISS',
    durationMs,
  };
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
  const matchedRoute = options.manifest.match(url.pathname);

  if (!matchedRoute) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
      },
    });
  }

  const isPurePublic = isPurePublicRoute(matchedRoute);
  const isGetOrHead = request.method === 'GET' || request.method === 'HEAD';
  const cacheKey = `html:${url.pathname}${url.search}`;

  if (isPurePublic && isGetOrHead && options.serverMemoryCache && !options.disableHtmlCache) {
    const cached = await options.serverMemoryCache.get(cacheKey);
    if (cached) {
      const durationMs = performance.now() - ssrStartTime;
      const remainingHtmlTtlMs = Math.max(0, cached.createdAt + cached.ttlMs - Date.now());
      const ttlSeconds = Math.max(0, Math.round(remainingHtmlTtlMs / 1000));
      const debugLoaders: DebugLoaderLogEntry[] = await Promise.all(
        (matchedRoute.loaders ?? []).map(async (loader) => {
          const resolvedArgs = resolveLoaderArgs(loader, matchedRoute.params, url.searchParams);
          const tags = loader.options?.cacheTag ? loader.options.cacheTag(resolvedArgs) : [];
          let loaderTtlSeconds = ttlSeconds;
          if (options.serverMemoryCache) {
            const loaderKey = `${loader.id}:${canonicalJson(resolvedArgs)}`;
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
            args: resolvedArgs as Record<string, unknown>,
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
        if (cached.tags.length > 0) {
          headers.set('Cache-Tag', cached.tags.join(', '));
        }
        return new Response(null, { status: 304, headers });
      }

      const reqNonce = generateCspNonce();
      const reqCsp = createCspHeader(reqNonce, options.cspTemplate);
      const html = replaceNonceSentinelAttributes(cached.jsonPayload, reqNonce);

      const headers = new Headers();
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', reqCsp);
      headers.set('ETag', cached.etag);
      headers.set(
        'Cache-Control',
        `public, max-age=0, s-maxage=${ttlSeconds}, stale-while-revalidate=60`,
      );
      if (cached.tags.length > 0) {
        headers.set('Cache-Tag', cached.tags.join(', '));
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
    !options.disablePpr
  ) {
    const shellCacheKey = `shell:${url.pathname}${url.search}`;
    let shellTemplate: string | null = null;
    let shellTtlMs: number | undefined;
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
        const args = resolveLoaderArgs(loader, matchedRoute.params, url.searchParams);
        const tags = loader.options?.cacheTag ? loader.options.cacheTag(args) : [];
        let loaderTtlSeconds = Math.max(0, Math.round(remainingShellTtlMs / 1000));
        if (options.serverMemoryCache) {
          const loaderKey = `${loader.id}:${canonicalJson(args)}`;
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

      const effectiveShellMemoryCache = options.disablePpr ? undefined : options.serverMemoryCache;
      const publicShellCtx = createRequestContext({ currentScope: 'public' });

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
                  searchParams: url.searchParams,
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
              return new Response('Not Found', {
                status: 404,
                headers: {
                  'Content-Type': 'text/plain; charset=utf-8',
                },
              });
            }

            headLoaderData = entry.data;
            const cacheKey = `${loader.id}:${canonicalJson(args)}`;
            publicCache[cacheKey] = {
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
            publicStaleTimes.push(entry.remainingTtlMs);
          }
        }

        const headMeta = await matchedRoute.head.resolve({
          data: headLoaderData,
          params: matchedRoute.params,
          searchParams: url.searchParams,
        });

        headHtml = renderHeadElements(headMeta);
      }

      for (const loader of loaderClassification.publicLoaders) {
        const args = resolveLoaderArgs(loader, matchedRoute.params, url.searchParams);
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
          return new Response('Not Found', {
            status: 404,
            headers: {
              'Content-Type': 'text/plain; charset=utf-8',
            },
          });
        }

        const cacheKey = `${loader.id}:${canonicalJson(args)}`;
        const entryMeta = {
          data: entry.data,
          etag: entry.etag,
          tags: entry.tags,
          scope: 'public' as const,
          serverStaleTime: entry.remainingTtlMs,
          staleTime: entry.staleTime,
        };
        publicCache[cacheKey] = entryMeta;

        for (const tag of entry.tags) {
          publicTags.push(tag);
        }
        publicStaleTimes.push(entry.remainingTtlMs);

        debugLoaders.push({
          scope: 'public',
          name: loader.id || loader.name || 'loader',
          args: args as Record<string, unknown>,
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

      const shellDataCache = createDataCache({ suspendOnMissing: true });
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
          initialPath: url.pathname,
        }),
      );

      const abortController = new AbortController();
      const shellReactStream = await renderToReadableStream(shellAppTree, {
        bootstrapModules: options.bootstrapModules,
        nonce: placeholderNonce,
        signal: abortController.signal,
        onError() {},
      });
      abortController.abort();

      const shellReader = shellReactStream.getReader();
      const decoder = new TextDecoder();
      let shellReactHtml = '';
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

      const earlyHeadHtml = generateEarlyHeadHtml({
        nonce: placeholderNonce,
        headHtml,
        lang: options.lang,
        rootId: options.rootId,
      });

      const closingHtml = generateClosingHtml({
        initialCacheJson: safeJsonSerialize({
          ...publicCache,
          ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
        }),
      });

      shellTemplate = earlyHeadHtml + shellReactHtml + closingHtml;
      const shellEtag = generateWeakEtag(shellTemplate);

      if (minPublicStaleTime > 0) {
        await options.serverMemoryCache.set(shellCacheKey, {
          jsonPayload: shellTemplate,
          etag: shellEtag,
          tags: combinedPublicTags,
          createdAt: Date.now(),
          ttlMs: minPublicStaleTime,
        });
      }
    }

    const reqNonce = generateCspNonce();
    const reqCsp = createCspHeader(reqNonce, options.cspTemplate);
    const instantiatedShell = replaceNonceSentinelAttributes(shellTemplate, reqNonce);

    const bodyCloseIndex = instantiatedShell.lastIndexOf('</body>');
    const shellPrefix =
      bodyCloseIndex !== -1 ? instantiatedShell.slice(0, bodyCloseIndex) : instantiatedShell;
    const shellSuffix = bodyCloseIndex !== -1 ? instantiatedShell.slice(bodyCloseIndex) : '';

    const headers = new Headers();
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Content-Security-Policy', reqCsp);
    headers.set('Cache-Control', 'no-cache, no-transform');
    headers.set('X-Reknew-PPR', '1');

    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }

    const sessionUser = options.getSessionUser ? await options.getSessionUser(request) : undefined;
    const ssrUserScope = await resolveSsrUserScope(request, options, sessionUser);

    const requestContext = createRequestContext({
      requestId: reqNonce,
      currentScope: 'private',
      cookies: options.getCookies ? options.getCookies(request) : {},
      headers: options.getHeaders ? options.getHeaders(request) : request.headers,
      sessionUser,
    });

    const encoder = new TextEncoder();
    const prefixBytes = encoder.encode(shellPrefix);
    const suffixBytes = encoder.encode(shellSuffix);

    const pprStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(prefixBytes);

        controller.enqueue(
          encoder.encode(generatePushScript(reqNonce, '__reknew_userScope__', ssrUserScope)),
        );

        try {
          await runWithRequestContext(requestContext, async () => {
            const privateResults = await Promise.all(
              loaderClassification.privateLoaders.map(async (loader) => {
                const args = resolveLoaderArgs(loader, matchedRoute.params, url.searchParams);
                const result = await loader(args);
                const normalized = normalizeLoaderData(result);
                const cacheKey = `${loader.id}:${canonicalJson(args)}`;
                const jsonStr = canonicalJson(normalized);
                const etag = generateWeakEtag(jsonStr);
                const tags = loader.options?.cacheTag ? loader.options.cacheTag(args) : [];
                const serverStaleTime =
                  loader.options?.serverStaleTime ?? loader.options?.staleTime ?? 300_000;
                const staleTime = loader.options?.staleTime ?? 0;
                const entryMeta = {
                  data: normalized,
                  etag,
                  tags,
                  scope: 'private' as const,
                  serverStaleTime,
                  staleTime,
                };
                return { loader, cacheKey, entryMeta };
              }),
            );

            for (const item of privateResults) {
              const pushScript = generatePushScript(reqNonce, item.cacheKey, item.entryMeta);
              controller.enqueue(encoder.encode(pushScript));
            }
          });
        } catch (err) {
          controller.error(err);
          return;
        }

        controller.enqueue(suffixBytes);
        controller.close();
      },
    });

    for (const loader of loaderClassification.privateLoaders) {
      const args = resolveLoaderArgs(loader, matchedRoute.params, url.searchParams);
      const tags = loader.options?.cacheTag ? loader.options.cacheTag(args) : [];
      debugLoaders.push({
        scope: 'private',
        name: loader.id || loader.name || 'loader',
        args: args as Record<string, unknown>,
        status: 'MISS',
        tags,
      });
    }

    const shellDurationMs = performance.now() - ssrStartTime;
    emitDebugLog({
      kind: 'ssr',
      mode: 'HYBRID',
      path: url.pathname,
      shellStatus: cachedShell ? 'HIT' : 'MISS',
      shellDurationMs,
      totalDurationMs: shellDurationMs,
      ttlSeconds: shellTtlMs !== undefined ? Math.max(0, Math.round(shellTtlMs / 1000)) : undefined,
      loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
    });

    return new Response(pprStream, {
      status: 200,
      headers,
    });
  }

  const nonce = generateCspNonce();
  const csp = createCspHeader(nonce, options.cspTemplate);
  const sessionUser = options.getSessionUser ? await options.getSessionUser(request) : undefined;
  const ssrUserScope = await resolveSsrUserScope(request, options, sessionUser);

  const requestContext = createRequestContext({
    requestId: nonce,
    currentScope: 'private',
    cookies: options.getCookies ? options.getCookies(request) : {},
    headers: options.getHeaders ? options.getHeaders(request) : request.headers,
    sessionUser,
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

      const effectiveMemoryCache = options.disableHtmlCache ? undefined : options.serverMemoryCache;

      const hoistedKeys = (matchedRoute.loaders ?? []).map(
        (l) =>
          `${l.id}:${canonicalJson(resolveLoaderArgs(l, matchedRoute.params, url.searchParams))}`,
      );
      if (matchedRoute.head?.loader) {
        const headArgs = matchedRoute.head.getArgs
          ? matchedRoute.head.getArgs({
              params: matchedRoute.params,
              searchParams: url.searchParams,
            })
          : undefined;
        hoistedKeys.push(`${matchedRoute.head.loader.id}:${canonicalJson(headArgs)}`);
      }
      requestContext.trackHoistedKeys?.(hoistedKeys);

      if (matchedRoute.head) {
        let headLoaderData: unknown;

        if (matchedRoute.head.loader) {
          const loader = matchedRoute.head.loader;
          const args = matchedRoute.head.getArgs
            ? matchedRoute.head.getArgs({
                params: matchedRoute.params,
                searchParams: url.searchParams,
              })
            : undefined;

          const headScope = loader.options?.scope ?? loader.scope;
          if (headScope === 'public') {
            const entry = await resolvePublicLoaderEntry(loader, args, effectiveMemoryCache);

            if (isRedirectEnvelope(entry)) {
              return new Response(null, {
                status: entry.status ?? 302,
                headers: {
                  Location: entry.location,
                },
              });
            }

            if (isNotFoundEnvelope(entry)) {
              return new Response('Not Found', {
                status: 404,
                headers: {
                  'Content-Type': 'text/plain; charset=utf-8',
                },
              });
            }

            headLoaderData = entry.data;
            const cacheKey = `${loader.id}:${canonicalJson(args)}`;
            initialCache[cacheKey] = {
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
            const result = await loader(args);

            if (isRedirectEnvelope(result)) {
              return new Response(null, {
                status: result.status ?? 302,
                headers: {
                  Location: result.location,
                },
              });
            }

            if (isNotFoundEnvelope(result)) {
              return new Response('Not Found', {
                status: 404,
                headers: {
                  'Content-Type': 'text/plain; charset=utf-8',
                },
              });
            }

            const normalizedHeadData = normalizeLoaderData(result);
            headLoaderData = normalizedHeadData;
            const cacheKey = `${loader.id}:${canonicalJson(args)}`;
            const headJsonStr = canonicalJson(normalizedHeadData);
            const headEtag = generateWeakEtag(headJsonStr);
            const headTagsRaw = loader.options?.cacheTag ? loader.options.cacheTag(args) : [];
            const headTags = Array.isArray(headTagsRaw) ? headTagsRaw : [];
            const headServerStaleTime =
              loader.options?.serverStaleTime ?? loader.options?.staleTime ?? 300_000;
            const headStaleTime = loader.options?.staleTime ?? 0;

            initialCache[cacheKey] = {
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

        const headMeta = await matchedRoute.head.resolve({
          data: headLoaderData,
          params: matchedRoute.params,
          searchParams: url.searchParams,
        });

        headHtml = renderHeadElements(headMeta);
      }

      if (matchedRoute.loaders) {
        for (const loader of matchedRoute.loaders) {
          const scope = loader.options?.scope ?? loader.scope;
          const args = resolveLoaderArgs(loader, matchedRoute.params, url.searchParams);

          if (scope === 'public') {
            const entry = await resolvePublicLoaderEntry(loader, args, effectiveMemoryCache);

            if (isRedirectEnvelope(entry)) {
              return new Response(null, {
                status: entry.status ?? 302,
                headers: {
                  Location: entry.location,
                },
              });
            }

            if (isNotFoundEnvelope(entry)) {
              return new Response('Not Found', {
                status: 404,
                headers: {
                  'Content-Type': 'text/plain; charset=utf-8',
                },
              });
            }

            const cacheKey = `${loader.id}:${canonicalJson(args)}`;
            const entryMeta = {
              data: entry.data,
              etag: entry.etag,
              tags: entry.tags,
              scope: 'public' as const,
              serverStaleTime: entry.remainingTtlMs,
              staleTime: entry.staleTime,
            };
            initialCache[cacheKey] = entryMeta;

            for (const tag of entry.tags) {
              allTags.push(tag);
            }
            allStaleTimes.push(entry.remainingTtlMs);

            debugLoaders.push({
              scope: 'public',
              name: loader.id || loader.name || 'loader',
              args: args as Record<string, unknown>,
              status: entry.status,
              durationMs: entry.durationMs,
              ttlSeconds: Math.max(0, Math.round(entry.remainingTtlMs / 1000)),
              tags: entry.tags,
            });
          } else {
            const privLoaderStart = performance.now();
            const result = await loader(args);
            const privDuration = performance.now() - privLoaderStart;

            if (isRedirectEnvelope(result)) {
              return new Response(null, {
                status: result.status ?? 302,
                headers: {
                  Location: result.location,
                },
              });
            }

            if (isNotFoundEnvelope(result)) {
              return new Response('Not Found', {
                status: 404,
                headers: {
                  'Content-Type': 'text/plain; charset=utf-8',
                },
              });
            }

            const normalizedResult = normalizeLoaderData(result);
            const cacheKey = `${loader.id}:${canonicalJson(args)}`;
            const jsonStr = canonicalJson(normalizedResult);
            const etag = generateWeakEtag(jsonStr);
            const tags = loader.options?.cacheTag ? loader.options.cacheTag(args) : [];
            const serverStaleTime =
              loader.options?.serverStaleTime ?? loader.options?.staleTime ?? 300_000;
            const staleTime = loader.options?.staleTime ?? 0;

            const entryMeta = {
              data: normalizedResult,
              etag,
              tags,
              scope: 'private' as const,
              serverStaleTime,
              staleTime,
            };
            initialCache[cacheKey] = entryMeta;

            if (Array.isArray(tags)) {
              for (const tag of tags) {
                allTags.push(tag);
              }
            }
            allStaleTimes.push(serverStaleTime);

            debugLoaders.push({
              scope: 'private',
              name: loader.id || loader.name || 'loader',
              args: args as Record<string, unknown>,
              status: 'MISS',
              durationMs: privDuration,
              tags: Array.isArray(tags) ? tags : [],
            });
          }
        }
      }

      const minServerStaleTime = allStaleTimes.length > 0 ? Math.min(...allStaleTimes) : 300_000;
      const combinedTags = Array.from(new Set(allTags));

      const serverCache = createDataCache({
        fetcher: async (loaderId, args) => {
          const l = getServerLoaderById(loaderId);
          if (l) {
            const data = await runWithRequestContext(requestContext, () => l(args));
            return {
              status: 200,
              data: normalizeLoaderData(data),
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
          initialPath: url.pathname,
        }),
      );

      const reactStream = await renderToReadableStream(appTree, {
        bootstrapModules: options.bootstrapModules,
        nonce,
      });

      const earlyHeadHtml = generateEarlyHeadHtml({
        nonce,
        headHtml,
        lang: options.lang,
        rootId: options.rootId,
      });

      const closingHtml = generateClosingHtml({
        initialCacheJson: safeJsonSerialize({
          ...initialCache,
          ...(!isPurePublic ? { userScope: ssrUserScope } : {}),
          ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
        }),
      });

      if (
        isPurePublic &&
        isGetOrHead &&
        options.serverMemoryCache &&
        !options.disableHtmlCache &&
        minServerStaleTime > 0
      ) {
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

        const fullHtml = earlyHeadHtml + reactHtml + closingHtml;
        const executedDuringRender = requestContext.getExecutedLoaders?.() ?? [];
        const hasUnhoistedNonPublicOrUntracked = executedDuringRender.some(
          (item) => item.isUnhoisted && (item.scope === 'private' || item.scope === 'public'),
        );
        const effectiveIsPurePublic = isPurePublic && !hasUnhoistedNonPublicOrUntracked;

        const headers = new Headers();
        headers.set('Content-Type', 'text/html; charset=utf-8');
        headers.set('Content-Security-Policy', csp);

        if (effectiveIsPurePublic) {
          const nonceSentinel = createNonceSentinel();
          const htmlTemplate = fullHtml.replaceAll(`nonce="${nonce}"`, `nonce="${nonceSentinel}"`);
          const etag = generateWeakEtag(htmlTemplate);

          await options.serverMemoryCache.set(cacheKey, {
            jsonPayload: htmlTemplate,
            etag,
            tags: combinedTags,
            createdAt: Date.now(),
            ttlMs: minServerStaleTime,
          });

          headers.set('ETag', etag);
          headers.set(
            'Cache-Control',
            `public, max-age=0, s-maxage=${Math.max(0, Math.round(minServerStaleTime / 1000))}, stale-while-revalidate=60`,
          );
          if (combinedTags.length > 0) {
            headers.set('Cache-Tag', combinedTags.join(', '));
          }

          const ifNoneMatch = request.headers.get('if-none-match');
          if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, etag)) {
            return new Response(null, { status: 304, headers });
          }
        } else {
          headers.set('Cache-Control', 'private, no-store, no-cache');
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

      const encoder = new TextEncoder();
      const earlyHeadBytes = encoder.encode(earlyHeadHtml);
      const closingBytes = encoder.encode(closingHtml);

      const combinedStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(earlyHeadBytes);

          const reader = reactStream.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              if (value) {
                controller.enqueue(value);
              }
            }
          } finally {
            reader.releaseLock();
          }

          controller.enqueue(closingBytes);
          controller.close();
        },
      });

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
        mode: loaderClassification.isPurePublic ? 'STATIC' : 'DYNAMIC',
        path: url.pathname,
        status: loaderClassification.isPurePublic ? 'MISS' : undefined,
        durationMs: totalDurationMs,
        ttlSeconds: loaderClassification.isPurePublic
          ? Math.max(0, Math.round(minServerStaleTime / 1000))
          : undefined,
        loaders: debugLoaders.length > 0 ? debugLoaders : undefined,
      });

      const headers = new Headers();
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', csp);
      headers.set('Cache-Control', 'no-cache, no-transform');

      return new Response(combinedStream, {
        status: 200,
        headers,
      });
    } catch (error: unknown) {
      if (isRedirectEnvelope(error)) {
        return new Response(null, {
          status: error.status ?? 302,
          headers: {
            Location: error.location,
          },
        });
      }

      if (isNotFoundEnvelope(error)) {
        return new Response('Not Found', {
          status: 404,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
          },
        });
      }

      throw error;
    }
  });
}
