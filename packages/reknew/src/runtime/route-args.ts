import type { MatchedRoute, RoutePreloadItem } from '../types';

/**
 * Resolves hoisted loader arguments using compiler-inferred argument mapping metadata.
 */
export function resolveLoaderArgs(
  loaderDef: unknown,
  params: Record<string, string>,
  searchParams: URLSearchParams,
): unknown {
  const l = loaderDef as {
    argsSource?: string;
    literalArgs?: Record<string, unknown>;
    paramKeyMap?: Record<string, string>;
    searchParamKeyMap?: Record<string, string>;
  };
  if (l.argsSource === 'none') {
    return {};
  }
  if (l.argsSource === 'literal') {
    return l.literalArgs ?? {};
  }
  if (l.argsSource === 'params') {
    if (l.paramKeyMap) {
      const result: Record<string, unknown> = l.literalArgs ? { ...l.literalArgs } : {};
      for (const [argKey, paramName] of Object.entries(l.paramKeyMap)) {
        if (params[paramName] !== undefined) {
          result[argKey] = params[paramName];
        }
      }
      return result;
    }
    return l.literalArgs ? { ...l.literalArgs, ...params } : params;
  }
  if (l.argsSource === 'searchParams') {
    if (l.searchParamKeyMap) {
      const result: Record<string, unknown> = l.literalArgs ? { ...l.literalArgs } : {};
      for (const [argKey, paramName] of Object.entries(l.searchParamKeyMap)) {
        const val = searchParams.get(paramName);
        if (val !== null) {
          result[argKey] = val;
        }
      }
      return result;
    }
    const raw = Object.fromEntries(searchParams.entries());
    return l.literalArgs ? { ...l.literalArgs, ...raw } : raw;
  }
  return params;
}

/**
 * Safely evaluates a matched route's optional `preloadLoaders` hook and returns normalized entries.
 */
export function evalMatchedPreloadEntries(
  matched: MatchedRoute | null,
  searchParams: URLSearchParams,
): RoutePreloadItem[] {
  if (!matched || typeof matched.preloadLoaders !== 'function') {
    return [];
  }
  try {
    const preloaded = matched.preloadLoaders({
      params: matched.params,
      searchParams,
    });
    if (!Array.isArray(preloaded)) {
      return [];
    }
    return preloaded.filter((item): item is RoutePreloadItem => Boolean(item?.loader?.id));
  } catch {
    return [];
  }
}
