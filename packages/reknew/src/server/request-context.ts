import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalJson } from '../runtime/cache/canonical-json';
import { setRequestContextGetter, setRequestContextRunner } from './loader-action';

export class PublicLoaderSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicLoaderSecurityError';
  }
}

export interface RequestContextOptions {
  requestId?: string;
  currentScope?: 'public' | 'private';
  cookies?: Record<string, string>;
  headers?: Headers;
  sessionUser?: unknown;
  invalidatedTags?: Set<string>;
}

export interface RequestContextData {
  requestId: string;
  currentScope?: 'public' | 'private';
  invalidatedTags: Set<string>;
  memoizeLoader<T>(loaderId: string, args: unknown, executor: () => Promise<T>): Promise<T>;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  getCookies(): Record<string, string>;
  getHeaders(): Headers;
  getSessionUser<T = unknown>(): T | undefined;
  assertCanAccessPrivate(resourceName: string): void;
  trackHoistedKeys?(keys: Iterable<string>): void;
  isHoistedKey?(key: string): boolean;
  recordExecutedLoader?(item: {
    loaderId: string;
    args: unknown;
    scope: 'public' | 'private';
    durationMs?: number;
    tags?: string[];
    ttlSeconds?: number;
    status: 'CACHED' | 'HIT' | 'MISS' | 'SWR';
  }): void;
  getExecutedLoaders?(): Array<{
    loaderId: string;
    args: unknown;
    scope: 'public' | 'private';
    durationMs?: number;
    tags?: string[];
    ttlSeconds?: number;
    status: 'CACHED' | 'HIT' | 'MISS' | 'SWR';
    isUnhoisted: boolean;
  }>;
}

const storage = new AsyncLocalStorage<RequestContextData>();
setRequestContextGetter(() => storage.getStore());

interface CachedResponseData {
  body: ArrayBuffer;
  status: number;
  statusText: string;
  headers: Headers;
}

export function runWithRequestContext<T>(
  context: RequestContextData,
  fn: () => T | Promise<T>,
): Promise<T> {
  return storage.run(context, () => Promise.resolve(fn()));
}
setRequestContextRunner(runWithRequestContext);

export function getRequestContext(): RequestContextData | undefined {
  return storage.getStore();
}

export function createRequestContext(init?: RequestContextOptions): RequestContextData {
  const requestId =
    init?.requestId ??
    (typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `req_${Math.random().toString(36).slice(2)}`);
  const currentScope = init?.currentScope;
  const cookies = init?.cookies ?? {};
  const headers = init?.headers ?? new Headers();
  const sessionUser = init?.sessionUser;
  const invalidatedTags = init?.invalidatedTags ?? new Set<string>();

  const loaderCache = new Map<string, Promise<unknown>>();
  const fetchCache = new Map<string, Promise<CachedResponseData>>();
  const trackedHoistedKeys = new Set<string>();
  const executedLoaders = new Map<
    string,
    {
      loaderId: string;
      args: unknown;
      scope: 'public' | 'private';
      durationMs?: number;
      tags?: string[];
      ttlSeconds?: number;
      status: 'CACHED' | 'HIT' | 'MISS' | 'SWR';
      isUnhoisted: boolean;
    }
  >();

  function trackHoistedKeys(keys: Iterable<string>): void {
    trackedHoistedKeys.clear();
    for (const k of keys) {
      trackedHoistedKeys.add(k);
    }
  }

  function isHoistedKey(key: string): boolean {
    return trackedHoistedKeys.has(key);
  }

  function recordExecutedLoader(item: {
    loaderId: string;
    args: unknown;
    scope: 'public' | 'private';
    durationMs?: number;
    tags?: string[];
    ttlSeconds?: number;
    status: 'CACHED' | 'HIT' | 'MISS' | 'SWR';
  }): void {
    const key = `${item.loaderId}:${canonicalJson(item.args)}`;
    const isUnhoisted = trackedHoistedKeys.size > 0 && !trackedHoistedKeys.has(key);
    executedLoaders.set(key, { ...item, isUnhoisted });
  }

  function getExecutedLoaders() {
    return Array.from(executedLoaders.values());
  }

  function assertCanAccessPrivate(resourceName: string): void {
    if (currentScope === 'public') {
      throw new PublicLoaderSecurityError(
        `Access to ${resourceName} is forbidden in public scope.`,
      );
    }
  }

  function memoizeLoader<T>(
    loaderId: string,
    args: unknown,
    executor: () => Promise<T>,
  ): Promise<T> {
    const key = `${loaderId}:${canonicalJson(args)}`;
    const isUnhoisted = trackedHoistedKeys.size > 0 && !trackedHoistedKeys.has(key);
    const existing = loaderCache.get(key);
    if (!executedLoaders.has(key)) {
      executedLoaders.set(key, {
        loaderId,
        args,
        scope: currentScope ?? 'private',
        status: existing ? 'HIT' : 'MISS',
        isUnhoisted,
      });
    }
    if (existing) {
      return existing as Promise<T>;
    }
    const start = performance.now();
    const promise = executor().then((val) => {
      const dur = performance.now() - start;
      const rec = executedLoaders.get(key);
      if (rec) {
        rec.durationMs = dur;
      }
      return val;
    });
    loaderCache.set(key, promise);
    return promise;
  }

  async function memoizedFetch(
    input: RequestInfo | URL,
    fetchInit?: RequestInit,
  ): Promise<Response> {
    const method = (
      fetchInit?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (method !== 'GET') {
      return globalThis.fetch(input, fetchInit);
    }

    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    let cached = fetchCache.get(url);
    if (!cached) {
      cached = (async () => {
        const response = await globalThis.fetch(input, fetchInit);
        const arrayBuffer = await response.arrayBuffer();
        return {
          body: arrayBuffer,
          status: response.status,
          statusText: response.statusText,
          headers: new Headers(response.headers),
        };
      })();
      fetchCache.set(url, cached);
    }

    const data = await cached;
    return new Response(data.body.slice(0), {
      status: data.status,
      statusText: data.statusText,
      headers: new Headers(data.headers),
    });
  }

  function getCookies(): Record<string, string> {
    assertCanAccessPrivate('cookies');
    return cookies;
  }

  function getHeaders(): Headers {
    assertCanAccessPrivate('headers');
    return headers;
  }

  function getSessionUser<T = unknown>(): T | undefined {
    assertCanAccessPrivate('session user');
    return sessionUser as T | undefined;
  }

  return {
    requestId,
    currentScope,
    invalidatedTags,
    memoizeLoader,
    fetch: memoizedFetch,
    getCookies,
    getHeaders,
    getSessionUser,
    assertCanAccessPrivate,
    trackHoistedKeys,
    isHoistedKey,
    recordExecutedLoader,
    getExecutedLoaders,
  };
}
