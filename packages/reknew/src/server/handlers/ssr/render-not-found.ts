import React from 'react';
import { renderToReadableStream } from 'react-dom/server';
import { DataCacheProvider, RouterRoot } from 'reknew';
import {
  canonicalJson,
  normalizeLoaderData,
  safeJsonSerialize,
} from '../../../runtime/cache/canonical-json';
import { createDataCache } from '../../../runtime/cache/data-cache';
import { mergeHeadMetadata, renderHeadElements } from '../../../runtime/react/head';
import { isNotFoundEnvelope, isRedirectEnvelope } from '../../../shared/envelopes';
import type { AnyHeadDefinition, AnyServerLoader, HeadMetadata } from '../../../types';
import { generateWeakEtag } from '../../etag';
import { getServerLoaderById, invokeValidatedLoader } from '../../loader-action';
import { evaluateLoaderTagsSafe } from '../../loader-key';
import {
  createRequestContext,
  getRequestContext,
  mergeContextResponseHeaders,
  type RequestContextData,
  runWithRequestContext,
} from '../../request-context';
import { buildCspHeader, generateCspNonce, generateEarlyHeadHtml } from '../early-head';
import type { SsrHandlerOptions } from '../ssr-handler';
import { injectCacheScriptIntoEarlyHead } from './html-document';
import { resolveEffectiveSessionUser, resolvePublicLoaderEntry } from './resolve-loaders';

export async function renderNotFoundHtmlResponse(
  request: Request,
  options: SsrHandlerOptions,
  // biome-ignore lint/suspicious/noExplicitAny: dynamic not-found component
  notFoundComp: React.ComponentType<any> | undefined,
  // biome-ignore lint/suspicious/noExplicitAny: dynamic layout components
  layouts: Array<React.ComponentType<any> | undefined>,
  requestContext?: RequestContextData,
  layoutParams: Record<string, string> = {},
  notFoundHead?: AnyHeadDefinition,
  layoutHeads: AnyHeadDefinition[] = [],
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
  const csp = buildCspHeader(nonce, {
    template: options.cspTemplate,
    directives: options.cspDirectives,
  });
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

  const effectiveNotFoundHead = notFoundHead ?? options.manifest.notFoundHead;
  const resolvedMetas: HeadMetadata[] = [];

  for (const layoutHead of layoutHeads) {
    try {
      let headData: unknown;
      if (layoutHead.loader) {
        const lScope = layoutHead.loader.options?.scope ?? layoutHead.loader.scope;
        const lArgs = layoutHead.getArgs
          ? layoutHead.getArgs({ params: layoutParams, searchParams: reqUrl.searchParams })
          : undefined;
        if (lScope === 'public') {
          const entry = await resolvePublicLoaderEntry(
            layoutHead.loader,
            lArgs,
            effectiveMemoryCache,
          );
          if (!isRedirectEnvelope(entry) && !isNotFoundEnvelope(entry)) {
            headData = entry.data;
          }
        } else {
          const validatedArgs = layoutHead.loader.options?.schema
            ? layoutHead.loader.options.schema.parse(lArgs)
            : lArgs;
          headData = await runWithRequestContext(effectiveCtx, () =>
            invokeValidatedLoader(layoutHead.loader as AnyServerLoader, validatedArgs),
          );
        }
      }
      const isPubLayoutHead =
        !layoutHead.loader ||
        (layoutHead.loader.options?.scope ?? layoutHead.loader.scope) === 'public';
      const lMeta = isPubLayoutHead
        ? await runWithRequestContext(createRequestContext({ currentScope: 'public' }), () =>
            layoutHead.resolve({
              data: headData,
              params: layoutParams,
              searchParams: reqUrl.searchParams,
            }),
          )
        : await runWithRequestContext(effectiveCtx, () =>
            layoutHead.resolve({
              data: headData,
              params: layoutParams,
              searchParams: reqUrl.searchParams,
            }),
          );
      resolvedMetas.push(lMeta);
    } catch {}
  }

  if (effectiveNotFoundHead) {
    try {
      const nfMeta = await runWithRequestContext(effectiveCtx, () =>
        effectiveNotFoundHead.resolve({
          params: layoutParams,
          searchParams: reqUrl.searchParams,
        }),
      );
      resolvedMetas.push(nfMeta);
    } catch {
      resolvedMetas.push({ meta: [{ name: 'robots', content: 'noindex' }] });
    }
  } else {
    resolvedMetas.push({ meta: [{ name: 'robots', content: 'noindex' }] });
  }

  const headHtml = renderHeadElements(mergeHeadMetadata(resolvedMetas), { nonce });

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
    ...resolvedNotFoundCache,
    __notFound: true,
    ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
  });
  const cacheScriptTag = `<script type="application/json" id="__REKNEW_CACHE__">${initialCacheJson}</script>`;
  const streamHeadHtml = injectCacheScriptIntoEarlyHead(earlyHeadHtml, cacheScriptTag);
  const html = `${streamHeadHtml}${reactHtml}</div>\n</body>\n</html>`;

  return new Response(html, {
    status: 404,
    headers: nfHeaders,
  });
}
