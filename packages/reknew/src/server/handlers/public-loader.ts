import { canonicalJson, normalizeLoaderData } from '../../runtime/cache/canonical-json';
import { isControlEnvelope } from '../../shared/envelopes';
import type { PlatformAdapter, ServerCacheEntry } from '../../types';
import { generateWeakEtag, matchesIfNoneMatch } from '../etag';
import { invokeValidatedLoader, type ServerLoader } from '../loader-action';
import { parseSchemaWithEmptyObjectFallback } from '../loader-key';
import type { ServerMemoryCache } from '../memory-cache';
import {
  createRequestContext,
  type RequestContextOptions,
  runWithRequestContext,
} from '../request-context';
import { verifyRevisionToken } from '../revision-token';
import { applyPublicCacheHeaders } from './ssr/html-document';

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous server loader registry
export type AnyServerLoader = ServerLoader<any, any>;

const CONTROL_ENVELOPE_SENTINEL = Symbol('reknewControlEnvelope');

function resolveCachedEntryState(cached: ServerCacheEntry): {
  data: unknown;
  etag: string;
  tags: string[];
  jsonPayload: string;
  isControl: boolean;
  ageSeconds: number;
} {
  const now = Date.now();
  const elapsedMs = Math.max(0, now - cached.createdAt);
  const ageSeconds = Math.floor(elapsedMs / 1000);
  const remainingTtlMs = Math.max(0, cached.createdAt + cached.ttlMs - now);

  let parsedData: unknown;
  let adjustedPayload = cached.jsonPayload;
  try {
    const parsedRaw = JSON.parse(cached.jsonPayload);
    if (typeof parsedRaw === 'object' && parsedRaw !== null && !Array.isArray(parsedRaw)) {
      const parsed = parsedRaw as Record<string, unknown>;
      parsedData = parsed.data;
      if (!isControlEnvelope(parsedData)) {
        adjustedPayload = JSON.stringify({
          ...parsed,
          etag: typeof parsed.etag === 'string' ? parsed.etag : cached.etag,
          tags: Array.isArray(parsed.tags) ? parsed.tags : cached.tags,
          serverStaleTime: remainingTtlMs,
        });
      }
    }
  } catch {
    parsedData = undefined;
  }

  return {
    data: parsedData,
    etag: cached.etag,
    tags: cached.tags,
    jsonPayload: adjustedPayload,
    isControl: isControlEnvelope(parsedData),
    ageSeconds,
  };
}

export interface PublicLoaderHandlerOptions {
  loaders: Record<string, AnyServerLoader>;
  buildId?: string;
  memoryCache?: ServerMemoryCache;
  contextInit?: RequestContextOptions;
  secrets?: [string, ...string[]];
  preventCrossSite?: boolean;
  requireReknewRequest?: boolean;
  /** Maximum decoded args query string length accepted by this handler. Default: 1024. */
  maxArgsLength?: number;
  platform?: PlatformAdapter;
}

export async function handlePublicLoader(
  request: Request,
  options: PublicLoaderHandlerOptions,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const url = new URL(request.url);
  const match = url.pathname.match(/\/loader\/([^/?#]+)$/);
  if (!match?.[1]) {
    return new Response('Not Found', { status: 404 });
  }

  let loaderId: string;
  try {
    loaderId = decodeURIComponent(match[1]);
  } catch {
    return new Response('Invalid URI encoding', { status: 400 });
  }

  if (options.preventCrossSite && request.headers.get('sec-fetch-site') === 'cross-site') {
    return new Response('Forbidden: cross-site request', { status: 403 });
  }

  if (options.requireReknewRequest && request.headers.get('x-reknew-request') !== '1') {
    return new Response('Forbidden: missing X-Reknew-Request header', { status: 403 });
  }

  const clientBuildId = url.searchParams.get('v') ?? request.headers.get('x-build-id');
  const isReloadRequired =
    options.buildId !== undefined && clientBuildId !== null && clientBuildId !== options.buildId;

  const maxArgsLength = options.maxArgsLength ?? 1024;
  const argsParam = url.searchParams.get('args');
  if (argsParam && argsParam.length > maxArgsLength) {
    return new Response('URI Too Long', { status: 414 });
  }

  let args: unknown;
  if (argsParam) {
    try {
      args = JSON.parse(argsParam);
    } catch {
      return new Response('Invalid JSON arguments', { status: 400 });
    }
  }

  const loader = Object.hasOwn(options.loaders, loaderId) ? options.loaders[loaderId] : undefined;
  if (!loader) {
    return new Response('Loader not found', { status: 404 });
  }

  if (loader.scope !== 'public') {
    return new Response('Loader is not public', { status: 403 });
  }

  let validatedArgs: unknown = args ?? {};
  if (loader.options.schema) {
    try {
      validatedArgs = parseSchemaWithEmptyObjectFallback(loader.options.schema, args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Schema validation failed: ${message}`, {
        status: 400,
      });
    }
  }

  const serverStaleTime = Math.max(0, loader.options.serverStaleTime ?? 300_000);
  const sMaxAge = Math.floor(serverStaleTime / 1000);
  const rawSwr = (loader.options as { serverSwrTime?: number }).serverSwrTime;
  const swrSeconds = rawSwr !== undefined ? Math.max(0, Math.floor(rawSwr / 1000)) : undefined;
  const ifNoneMatch = request.headers.get('if-none-match');
  const rev = url.searchParams.get('rev');

  let isBypassedByRev = false;
  const loaderTags: string[] = loader.options.cacheTag
    ? loader.options.cacheTag(validatedArgs)
    : [];

  if (rev && loaderTags.length > 0 && options.secrets && options.secrets.length > 0) {
    const verification = await verifyRevisionToken({
      token: rev,
      loaderTags,
      secrets: options.secrets,
    });
    if (verification.valid) {
      isBypassedByRev = true;
    }
  }

  function buildHeaders(
    etag: string,
    ageSeconds?: number,
    isControl = false,
    tags: string[] = [],
  ): Headers {
    const headers = new Headers();
    headers.set('Content-Type', 'application/json');
    headers.set('ETag', etag);
    if (isBypassedByRev) {
      headers.set('Cache-Control', 'private, no-store');
      headers.set('X-Reknew-Rev', 'bypass');
    } else if (isControl) {
      headers.set('Cache-Control', 'private, no-store');
    } else {
      applyPublicCacheHeaders(headers, {
        sMaxAgeSeconds: sMaxAge,
        swrSeconds,
        tags,
        platform: options.platform,
      });
      if (ageSeconds !== undefined && ageSeconds >= 0) {
        headers.set('Age', String(ageSeconds));
      }
    }
    if (isReloadRequired) {
      headers.set('X-Reload-Required', 'true');
    }
    return headers;
  }

  const cacheKey = `${loader.id}:${canonicalJson(validatedArgs)}`;

  if (!isBypassedByRev && serverStaleTime > 0 && options.memoryCache) {
    const cached = await options.memoryCache.get(cacheKey);
    if (cached) {
      const resolved = resolveCachedEntryState(cached);

      if (!resolved.isControl && matchesIfNoneMatch(ifNoneMatch, resolved.etag)) {
        return new Response(null, {
          status: 304,
          headers: buildHeaders(resolved.etag, resolved.ageSeconds, false, resolved.tags),
        });
      }
      return new Response(request.method === 'HEAD' ? null : resolved.jsonPayload, {
        status: 200,
        headers: buildHeaders(
          resolved.etag,
          resolved.ageSeconds,
          resolved.isControl,
          resolved.tags,
        ),
      });
    }
  }

  const ctx = createRequestContext({
    ...options.contextInit,
    currentScope: 'public',
  });

  const compute = async () => {
    let rawData: unknown;
    try {
      rawData = await runWithRequestContext(ctx, () =>
        invokeValidatedLoader(loader, validatedArgs),
      );
    } catch (err) {
      if (isControlEnvelope(err)) {
        rawData = err;
      } else {
        throw err;
      }
    }
    const data = normalizeLoaderData(rawData);
    const isControl = isControlEnvelope(data);
    const evaluatedTags = loader.options.cacheTag ? loader.options.cacheTag(validatedArgs) : [];
    const etag = generateWeakEtag(canonicalJson(data));
    const bodyObj = {
      data,
      etag,
      tags: evaluatedTags,
      serverStaleTime: isControl ? 0 : serverStaleTime,
    };
    const jsonPayload = JSON.stringify(bodyObj);
    return {
      data,
      etag,
      tags: evaluatedTags,
      jsonPayload,
      isControl,
    };
  };

  let entryData: {
    data: unknown;
    etag: string;
    tags: string[];
    jsonPayload: string;
    isControl: boolean;
  };

  let ageSeconds: number | undefined;

  if (isBypassedByRev) {
    entryData = await compute();
    if (options.memoryCache && serverStaleTime > 0 && !entryData.isControl) {
      await options.memoryCache.set(cacheKey, {
        jsonPayload: entryData.jsonPayload,
        etag: entryData.etag,
        tags: entryData.tags,
        createdAt: Date.now(),
        ttlMs: serverStaleTime,
      });
    }
  } else if (options.memoryCache && serverStaleTime > 0) {
    const memoryCache = options.memoryCache;
    try {
      const cachedEntry = await memoryCache.fetchOrSet(cacheKey, async () => {
        const computed = await compute();
        if (computed.isControl) {
          throw { [CONTROL_ENVELOPE_SENTINEL]: computed };
        }
        return {
          jsonPayload: computed.jsonPayload,
          etag: computed.etag,
          tags: computed.tags,
          createdAt: Date.now(),
          ttlMs: serverStaleTime,
        };
      });
      const resolved = resolveCachedEntryState(cachedEntry);
      ageSeconds = resolved.ageSeconds;
      entryData = {
        data: resolved.data,
        etag: resolved.etag,
        tags: resolved.tags,
        jsonPayload: resolved.jsonPayload,
        isControl: resolved.isControl,
      };
    } catch (err) {
      if (err && typeof err === 'object' && CONTROL_ENVELOPE_SENTINEL in err) {
        entryData = (
          err as Record<
            typeof CONTROL_ENVELOPE_SENTINEL,
            {
              data: unknown;
              etag: string;
              tags: string[];
              jsonPayload: string;
              isControl: boolean;
            }
          >
        )[CONTROL_ENVELOPE_SENTINEL];
      } else {
        throw err;
      }
    }
  } else {
    entryData = await compute();
  }

  if (!isBypassedByRev && !entryData.isControl && matchesIfNoneMatch(ifNoneMatch, entryData.etag)) {
    return new Response(null, {
      status: 304,
      headers: buildHeaders(entryData.etag, ageSeconds, false, entryData.tags),
    });
  }

  return new Response(request.method === 'HEAD' ? null : entryData.jsonPayload, {
    status: 200,
    headers: buildHeaders(entryData.etag, ageSeconds, entryData.isControl, entryData.tags),
  });
}
