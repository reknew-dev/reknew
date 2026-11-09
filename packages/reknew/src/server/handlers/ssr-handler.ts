import React from 'react';
import { renderToReadableStream } from 'react-dom/server';
import { DataCacheProvider, RouterRoot } from 'reknew';
import {
  canonicalJson,
  normalizeLoaderData,
  safeJsonSerialize,
} from '../../runtime/cache/canonical-json';
import { renderHeadElements } from '../../runtime/react/head';
import type { MatchedRoute, NotFoundEnvelope, RedirectEnvelope, RouteManifest } from '../../types';
import { generateWeakEtag, matchesIfNoneMatch } from '../etag';
import type { ServerMemoryCache } from '../memory-cache';
import { createRequestContext, runWithRequestContext } from '../request-context';
import {
  createCspHeader,
  generateClosingHtml,
  generateCspNonce,
  generateEarlyHeadHtml,
} from './early-head';

export interface SsrHandlerOptions {
  manifest: RouteManifest;
  bootstrapModules?: string[];
  lang?: string;
  rootId?: string;
  cspTemplate?: string;
  getCookies?: (req: Request) => Record<string, string>;
  getHeaders?: (req: Request) => Headers;
  getSessionUser?: (req: Request) => Promise<unknown> | unknown;
  userScopeSecret?: string;
  serverMemoryCache?: ServerMemoryCache;
  disableHtmlCache?: boolean;
  disablePpr?: boolean;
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

/**
 * Handles streaming SSR request with early head flush and data cache injection.
 */
export async function handleSsr(request: Request, options: SsrHandlerOptions): Promise<Response> {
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
      const ifNoneMatch = request.headers.get('if-none-match');
      if (ifNoneMatch && matchesIfNoneMatch(ifNoneMatch, cached.etag)) {
        const headers = new Headers();
        headers.set('ETag', cached.etag);
        headers.set(
          'Cache-Control',
          `public, max-age=0, s-maxage=${Math.max(0, Math.round(cached.ttlMs / 1000))}, stale-while-revalidate=60`,
        );
        if (cached.tags.length > 0) {
          headers.set('Cache-Tag', cached.tags.join(', '));
        }
        return new Response(null, { status: 304, headers });
      }

      const reqNonce = generateCspNonce();
      const reqCsp = createCspHeader(reqNonce, options.cspTemplate);
      const html = cached.jsonPayload.replaceAll('__REKNEW_NONCE__', reqNonce);

      const headers = new Headers();
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('Content-Security-Policy', reqCsp);
      headers.set('ETag', cached.etag);
      headers.set(
        'Cache-Control',
        `public, max-age=0, s-maxage=${Math.max(0, Math.round(cached.ttlMs / 1000))}, stale-while-revalidate=60`,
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

  const nonce = generateCspNonce();
  const csp = createCspHeader(nonce, options.cspTemplate);

  const requestContext = createRequestContext({
    requestId: nonce,
    currentScope: 'private',
    cookies: options.getCookies ? options.getCookies(request) : {},
    headers: options.getHeaders ? options.getHeaders(request) : request.headers,
    sessionUser: options.getSessionUser ? await options.getSessionUser(request) : undefined,
  });

  return runWithRequestContext(requestContext, async () => {
    try {
      const initialCache: Record<string, { data: unknown; etag?: string; tags?: string[] }> = {};
      const allTags: string[] = [];
      const allStaleTimes: number[] = [];
      let headHtml = '';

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
          const cacheKey = args !== undefined ? `${loader.id}:${canonicalJson(args)}` : loader.id;
          initialCache[cacheKey] = { data: normalizedHeadData };

          if (loader.options?.cacheTag && args !== undefined) {
            const t = loader.options.cacheTag(args);
            if (Array.isArray(t)) {
              for (const tag of t) {
                allTags.push(tag);
              }
            }
          }
          const headStale = loader.options?.serverStaleTime ?? loader.options?.staleTime ?? 300_000;
          allStaleTimes.push(headStale);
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
          const args = matchedRoute.params;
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
            serverStaleTime,
            staleTime,
          };
          initialCache[cacheKey] = entryMeta;
          initialCache[loader.id] = entryMeta;

          if (Array.isArray(tags)) {
            for (const tag of tags) {
              allTags.push(tag);
            }
          }
          allStaleTimes.push(serverStaleTime);
        }
      }

      const minServerStaleTime = allStaleTimes.length > 0 ? Math.min(...allStaleTimes) : 300_000;
      const combinedTags = Array.from(new Set(allTags));

      const appTree = React.createElement(
        DataCacheProvider,
        { initialData: initialCache },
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
        initialCacheJson: safeJsonSerialize(initialCache),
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
        const htmlTemplate = fullHtml.replaceAll(nonce, '__REKNEW_NONCE__');
        const etag = generateWeakEtag(htmlTemplate);

        await options.serverMemoryCache.set(cacheKey, {
          jsonPayload: htmlTemplate,
          etag,
          tags: combinedTags,
          createdAt: Date.now(),
          ttlMs: minServerStaleTime,
        });

        const headers = new Headers();
        headers.set('Content-Type', 'text/html; charset=utf-8');
        headers.set('Content-Security-Policy', csp);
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

        if (request.method === 'HEAD') {
          return new Response(null, { status: 200, headers });
        }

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
