import type { HttpMethod, PlatformAdapter, RouteManifest } from '../../types';
import { flushContextInvalidations } from '../cache-invalidation';
import type { ServerMemoryCache } from '../memory-cache';
import {
  createRequestContext,
  getRequestContext,
  mergeContextResponseHeaders,
  runWithRequestContext,
} from '../request-context';
import { resolveEffectiveSessionUser } from './ssr/resolve-loaders';

/** Options for dispatching an incoming Request to a matched API route handler. */
export interface ApiHandlerOptions {
  manifest: RouteManifest;
  memoryCache?: ServerMemoryCache;
  platform?: PlatformAdapter;
  getCookies?: (req: Request) => Record<string, string>;
  getHeaders?: (req: Request) => Headers;
  getSessionUser?: (req: Request) => Promise<unknown> | unknown;
}

const SUPPORTED_METHODS: readonly HttpMethod[] = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
];

function computeAllowedMethods(handlers: Partial<Record<HttpMethod, unknown>>): HttpMethod[] {
  const allowed = new Set<HttpMethod>();
  for (const method of SUPPORTED_METHODS) {
    if (typeof handlers[method] === 'function') {
      allowed.add(method);
    }
  }
  if (allowed.has('GET')) {
    allowed.add('HEAD');
  }
  allowed.add('OPTIONS');
  return SUPPORTED_METHODS.filter((m) => allowed.has(m));
}

function hasContextResponseHeaders(headers: Headers | undefined): boolean {
  if (!headers) {
    return false;
  }
  if (typeof headers.getSetCookie === 'function' && headers.getSetCookie().length > 0) {
    return true;
  }
  let found = false;
  headers.forEach(() => {
    found = true;
  });
  return found;
}

/**
 * Dispatches a Web Standards Request to a matching API route handler.
 * Returns null when no API route matches the request pathname.
 */
export async function handleApiRoute(
  request: Request,
  options: ApiHandlerOptions,
): Promise<Response | null> {
  if (!options.manifest.matchApi) {
    return null;
  }

  const url = new URL(request.url);
  const matched = options.manifest.matchApi(url.pathname);
  if (!matched) {
    return null;
  }

  const method = request.method.toUpperCase() as HttpMethod;
  const allowed = computeAllowedMethods(matched.handlers);
  const allowHeader = allowed.join(', ');

  let handler = matched.handlers[method];
  let isHeadFallbackToGet = false;

  if (typeof handler !== 'function') {
    if (method === 'HEAD' && typeof matched.handlers.GET === 'function') {
      handler = matched.handlers.GET;
      isHeadFallbackToGet = true;
    } else if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { Allow: allowHeader },
      });
    } else {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: {
          Allow: allowHeader,
          'Content-Type': 'text/plain; charset=utf-8',
        },
      });
    }
  }

  const existingCtx = getRequestContext();
  const sessionUser = await resolveEffectiveSessionUser(request, options);
  const ctx =
    existingCtx ??
    createRequestContext({
      currentScope: 'private',
      cookies: options.getCookies ? options.getCookies(request) : {},
      headers: options.getHeaders ? options.getHeaders(request) : request.headers,
      sessionUser,
    });

  const rawResponse = existingCtx
    ? await handler(request, {
        params: matched.params,
        searchParams: url.searchParams,
      })
    : await runWithRequestContext(ctx, () =>
        handler(request, {
          params: matched.params,
          searchParams: url.searchParams,
        }),
      );

  await flushContextInvalidations(ctx, options.memoryCache, {
    clearAfterFlush: true,
    platform: options.platform,
  });

  const ctxHeaders = ctx.getResponseHeaders?.();
  const needsHeaderMerge = !existingCtx && hasContextResponseHeaders(ctxHeaders);

  if (!needsHeaderMerge && !isHeadFallbackToGet) {
    return rawResponse;
  }

  const finalHeaders = new Headers(rawResponse.headers);
  if (needsHeaderMerge) {
    mergeContextResponseHeaders(finalHeaders, ctx);
  }

  if (isHeadFallbackToGet) {
    await rawResponse.body?.cancel().catch(() => {});
    return new Response(null, {
      status: rawResponse.status,
      statusText: rawResponse.statusText,
      headers: finalHeaders,
    });
  }

  return new Response(rawResponse.body, {
    status: rawResponse.status,
    statusText: rawResponse.statusText,
    headers: finalHeaders,
  });
}
