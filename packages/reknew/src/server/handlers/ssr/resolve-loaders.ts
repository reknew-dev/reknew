import { canonicalJson, normalizeLoaderData } from '../../../runtime/cache/canonical-json';
import { getRouteHeads } from '../../../runtime/react/head';
import { resolveLoaderArgs } from '../../../runtime/route-args';
import { isErrorEnvelope, isNotFoundEnvelope, isRedirectEnvelope } from '../../../shared/envelopes';
import type {
  ErrorEnvelope,
  MatchedRoute,
  NotFoundEnvelope,
  RedirectEnvelope,
} from '../../../types';
import { generateWeakEtag } from '../../etag';
import { invokeValidatedLoader } from '../../loader-action';
import { buildLoaderCacheKey } from '../../loader-key';
import type { ServerMemoryCache } from '../../memory-cache';
import {
  createRequestContext,
  getRequestContext,
  runWithRequestContext,
} from '../../request-context';
import type { AnyServerLoader } from '../public-loader';

const explicitPreloadArgsMap = new WeakMap<object, unknown>();

export function resolveEffectiveLoaderArgs(
  loader: AnyServerLoader,
  params: Record<string, string>,
  searchParams: URLSearchParams,
): unknown {
  if (explicitPreloadArgsMap.has(loader)) {
    return explicitPreloadArgsMap.get(loader);
  }
  return resolveLoaderArgs(loader, params, searchParams);
}

export function buildEffectiveMatchedRoute(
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

export function isPurePublicRoute(matchedRoute: MatchedRoute): boolean {
  for (const headDef of getRouteHeads(matchedRoute)) {
    if (headDef.loader) {
      const headScope = headDef.loader.options?.scope ?? headDef.loader.scope;
      if (headScope !== 'public') {
        return false;
      }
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

export function classifyRouteLoaders(matchedRoute: MatchedRoute): {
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
  const hasPrivateHeadLoader = getRouteHeads(matchedRoute).some((headDef) => {
    if (!headDef.loader) {
      return false;
    }
    const scope = headDef.loader.options?.scope ?? headDef.loader.scope;
    return scope !== 'public';
  });
  const isMixed = publicLoaders.length > 0 && privateLoaders.length > 0 && !hasPrivateHeadLoader;

  return { isPurePublic, isMixed, publicLoaders, privateLoaders };
}

const SSR_CONTROL_SENTINEL = Symbol('reknewSsrControl');

export interface ResolvedPublicLoaderEntry {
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

export async function resolvePublicLoaderEntry(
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

export async function resolveEffectiveSessionUser(
  request: Request,
  options: { getSessionUser?: (req: Request) => Promise<unknown> | unknown },
): Promise<unknown> {
  const existingCtx = getRequestContext();
  if (existingCtx && existingCtx.currentScope !== 'public') {
    if (existingCtx.hasExplicitSessionUser?.()) {
      return existingCtx.getSessionUser();
    }
    if (existingCtx.resolveSessionUserAsync) {
      return await existingCtx.resolveSessionUserAsync();
    }
    const existingUser = existingCtx.getSessionUser();
    if (existingUser !== undefined) {
      return existingUser;
    }
  }
  return options.getSessionUser ? await options.getSessionUser(request) : undefined;
}
