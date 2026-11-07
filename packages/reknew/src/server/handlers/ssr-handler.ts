import React from 'react';
import { renderToReadableStream } from 'react-dom/server';
import { DataCacheProvider, RouterRoot } from 'reknew';
import {
  canonicalJson,
  normalizeLoaderData,
  safeJsonSerialize,
} from '../../runtime/cache/canonical-json';
import { renderHeadElements } from '../../runtime/react/head';
import type { NotFoundEnvelope, RedirectEnvelope, RouteManifest } from '../../types';
import { generateWeakEtag } from '../etag';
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
          const computedTag = loader.options?.cacheTag ? loader.options.cacheTag(args) : undefined;
          const tags = computedTag ? [computedTag] : [];
          const serverStaleTime = loader.options?.serverStaleTime ?? loader.options?.staleTime ?? 0;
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
        }
      }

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
