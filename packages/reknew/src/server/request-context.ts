import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalJson } from '../runtime/cache/canonical-json';
import { setRequestContextGetter, setRequestContextRunner } from './loader-action';

export class PublicLoaderSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublicLoaderSecurityError';
  }
}

/** Options for serializing a Set-Cookie response header. */
export interface SetCookieOptions {
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function serializeSetCookie(
  name: string,
  value: string,
  options?: SetCookieOptions,
): string {
  if (!COOKIE_NAME_RE.test(name)) {
    throw new Error(`Invalid cookie name: ${name}`);
  }
  if (options?.path !== undefined && /[;\r\n]/.test(options.path)) {
    throw new Error('Invalid cookie path');
  }
  if (options?.domain !== undefined && /[;\r\n]/.test(options.domain)) {
    throw new Error('Invalid cookie domain');
  }
  if (options?.maxAge !== undefined && !Number.isFinite(options.maxAge)) {
    throw new Error('Invalid cookie maxAge');
  }
  if (options?.expires !== undefined && Number.isNaN(options.expires.getTime())) {
    throw new Error('Invalid cookie expires date');
  }
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options?.path ?? '/'}`];
  if (options?.domain) {
    parts.push(`Domain=${options.domain}`);
  }
  if (options?.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.trunc(options.maxAge)}`);
  }
  if (options?.expires) {
    parts.push(`Expires=${options.expires.toUTCString()}`);
  }
  if (options?.httpOnly) {
    parts.push('HttpOnly');
  }
  if (options?.secure) {
    parts.push('Secure');
  }
  if (options?.sameSite) {
    parts.push(`SameSite=${options.sameSite}`);
  }
  return parts.join('; ');
}

export interface RequestContextOptions {
  requestId?: string;
  currentScope?: 'public' | 'private';
  cookies?: Record<string, string>;
  headers?: Headers;
  sessionUser?: unknown;
  resolveSessionUser?: () => Promise<unknown> | unknown;
  locals?: Map<string, unknown>;
  invalidatedTags?: Set<string>;
  invalidatedKeys?: Set<string>;
}

export interface RequestContextData {
  requestId: string;
  currentScope?: 'public' | 'private';
  invalidatedTags: Set<string>;
  invalidatedKeys: Set<string>;
  memoizeLoader<T>(loaderId: string, args: unknown, executor: () => Promise<T>): Promise<T>;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  getCookies(): Record<string, string>;
  getHeaders(): Headers;
  getSessionUser<T = unknown>(): T | undefined;
  hasExplicitSessionUser?(): boolean;
  resolveSessionUserAsync?<T = unknown>(): Promise<T | undefined>;
  /** Updates the authenticated session user for the current private request context. */
  setSessionUser?(user: unknown): void;
  /** Stores a request-scoped local value inside the current private request context. */
  set?<T = unknown>(key: string, value: T): void;
  /** Retrieves a request-scoped local value from the current private request context. */
  get?<T = unknown>(key: string): T | undefined;
  getLocalsMap?(): Map<string, unknown>;
  assertCanAccessPrivate(resourceName: string): void;
  setResponseHeader?(name: string, value: string): void;
  appendResponseHeader?(name: string, value: string): void;
  setCookie?(name: string, value: string, options?: SetCookieOptions): void;
  deleteCookie?(name: string, options?: Pick<SetCookieOptions, 'path' | 'domain'>): void;
  getResponseHeaders?(): Headers;
  getAppendedResponseHeaderNames?(): ReadonlySet<string>;
  markHeadersSent?(): void;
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

const ALS_STORAGE_SYMBOL = Symbol.for('reknew.RequestContextStorage');
const globalAlsRegistry = globalThis as unknown as Record<
  symbol,
  AsyncLocalStorage<RequestContextData> | undefined
>;

function getOrCreateRequestContextStorage(): AsyncLocalStorage<RequestContextData> {
  const existing = globalAlsRegistry[ALS_STORAGE_SYMBOL];
  if (existing) {
    return existing;
  }
  const created = new AsyncLocalStorage<RequestContextData>();
  globalAlsRegistry[ALS_STORAGE_SYMBOL] = created;
  return created;
}

const storage = getOrCreateRequestContextStorage();
setRequestContextGetter(() => storage.getStore());

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'api-key',
  'set-cookie',
]);

function detectSensitiveHeader(input: RequestInfo | URL, fetchInit?: RequestInit): string | null {
  if (fetchInit?.headers) {
    if (fetchInit.headers instanceof Headers) {
      for (const key of SENSITIVE_HEADERS) {
        if (fetchInit.headers.has(key)) {
          return key;
        }
      }
    } else if (Array.isArray(fetchInit.headers)) {
      for (const [key] of fetchInit.headers) {
        if (typeof key === 'string' && SENSITIVE_HEADERS.has(key.toLowerCase())) {
          return key;
        }
      }
    } else if (typeof fetchInit.headers === 'object') {
      for (const key of Object.keys(fetchInit.headers)) {
        if (SENSITIVE_HEADERS.has(key.toLowerCase())) {
          return key;
        }
      }
    }
  }

  if (typeof Request !== 'undefined' && input instanceof Request) {
    for (const key of SENSITIVE_HEADERS) {
      if (input.headers.has(key)) {
        return key;
      }
    }
  }

  return null;
}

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
  let sessionUser = init?.sessionUser;
  let sessionUserExplicitlySet =
    init !== undefined && 'sessionUser' in init && init.sessionUser !== undefined;
  let sessionUserResolved = sessionUserExplicitlySet;
  let sessionUserPromise: Promise<unknown> | null = null;
  const locals = init?.locals ?? new Map<string, unknown>();
  const invalidatedTags = init?.invalidatedTags ?? new Set<string>();
  const invalidatedKeys = init?.invalidatedKeys ?? new Set<string>();

  const loaderCache = new Map<string, Promise<unknown>>();
  const fetchCache = new Map<string, Promise<CachedResponseData>>();
  const responseHeaders = new Headers();
  const appendedHeaderNames = new Set<string>();
  const trackedHoistedKeys = new Set<string>();
  let hasTrackedHoistedKeys = false;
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
    hasTrackedHoistedKeys = true;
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
    const isUnhoisted = hasTrackedHoistedKeys && !trackedHoistedKeys.has(key);
    executedLoaders.set(key, { ...item, isUnhoisted });
  }

  function getExecutedLoaders() {
    return Array.from(executedLoaders.values());
  }

  function getActiveScope(): 'public' | 'private' | undefined {
    return storage.getStore()?.currentScope ?? currentScope;
  }

  function assertCanAccessPrivate(resourceName: string): void {
    if (getActiveScope() === 'public') {
      const isDev =
        typeof import.meta !== 'undefined' &&
        (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true;
      const guide = isDev
        ? ` Accessing "${resourceName}" inside a public loader leaks personalized or privileged data to public CDNs and shared memory caches. To resolve this, change the loader to scope: 'private', or remove the "${resourceName}" dependency.`
        : ` Access to ${resourceName} is forbidden in public scope.`;
      throw new PublicLoaderSecurityError(
        `[Security Guard] Public loader cannot access private resource "${resourceName}".${guide}`,
      );
    }
  }

  function memoizeLoader<T>(
    loaderId: string,
    args: unknown,
    executor: () => Promise<T>,
  ): Promise<T> {
    const key = `${loaderId}:${canonicalJson(args)}`;
    const isUnhoisted = hasTrackedHoistedKeys && !trackedHoistedKeys.has(key);
    const existing = loaderCache.get(key);
    if (!executedLoaders.has(key)) {
      executedLoaders.set(key, {
        loaderId,
        args,
        scope: getActiveScope() ?? 'private',
        status: existing ? 'HIT' : 'MISS',
        isUnhoisted,
      });
    }
    if (existing) {
      return existing as Promise<T>;
    }
    const start = performance.now();
    const promise = executor().then(
      (val) => {
        const dur = performance.now() - start;
        const rec = executedLoaders.get(key);
        if (rec) {
          rec.durationMs = dur;
        }
        return val;
      },
      (err) => {
        if (loaderCache.get(key) === promise) {
          loaderCache.delete(key);
        }
        throw err;
      },
    );
    loaderCache.set(key, promise);
    return promise;
  }

  async function memoizedFetch(
    input: RequestInfo | URL,
    fetchInit?: RequestInit,
  ): Promise<Response> {
    const activeScope = getActiveScope();
    if (activeScope === 'public') {
      const sensitiveHeader = detectSensitiveHeader(input, fetchInit);
      if (sensitiveHeader) {
        const isDev =
          typeof import.meta !== 'undefined' &&
          (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true;
        const guide = isDev
          ? ` Including sensitive authentication header "${sensitiveHeader}" inside a public loader can leak personalized data or credentials to public CDNs and shared memory caches. To resolve this, change the loader to scope: 'private', or remove the "${sensitiveHeader}" header.`
          : ` Sensitive header "${sensitiveHeader}" is forbidden in public scope fetch.`;
        throw new PublicLoaderSecurityError(
          `[Security Guard] Public loader cannot send sensitive header "${sensitiveHeader}".${guide}`,
        );
      }
    }

    const method = (
      fetchInit?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    if (method !== 'GET' || fetchInit?.signal) {
      return globalThis.fetch(input, fetchInit);
    }

    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const effectiveHeaders =
      fetchInit?.headers !== undefined
        ? new Headers(fetchInit.headers)
        : new Headers(
            typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined,
          );
    const sortedHeaders = Array.from(effectiveHeaders.entries())
      .map(([k, v]) => [k.toLowerCase(), v] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    const fetchKey = sortedHeaders.length > 0 ? `${url}:${canonicalJson(sortedHeaders)}` : url;

    let cached = fetchCache.get(fetchKey);
    if (!cached) {
      const pending = (async () => {
        const response = await globalThis.fetch(input, fetchInit);
        const arrayBuffer = await response.arrayBuffer();
        return {
          body: arrayBuffer,
          status: response.status,
          statusText: response.statusText,
          headers: new Headers(response.headers),
        };
      })();
      cached = pending.catch((err) => {
        if (fetchCache.get(fetchKey) === cached) {
          fetchCache.delete(fetchKey);
        }
        throw err;
      });
      fetchCache.set(fetchKey, cached);
    }

    const data = await cached;
    const isNullBody =
      data.status === 101 || data.status === 204 || data.status === 205 || data.status === 304;
    return new Response(isNullBody ? null : data.body.slice(0), {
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

  function hasExplicitSessionUser(): boolean {
    assertCanAccessPrivate('session user');
    return sessionUserExplicitlySet;
  }

  function setSessionUser(user: unknown): void {
    assertCanAccessPrivate('session user');
    sessionUser = user;
    sessionUserExplicitlySet = true;
    sessionUserResolved = true;
    sessionUserPromise = null;
  }

  async function resolveSessionUserAsync<T = unknown>(): Promise<T | undefined> {
    assertCanAccessPrivate('session user');
    if (sessionUserResolved) {
      return sessionUser as T | undefined;
    }
    if (!init?.resolveSessionUser) {
      sessionUserResolved = true;
      return sessionUser as T | undefined;
    }
    if (!sessionUserPromise) {
      sessionUserPromise = Promise.resolve(init.resolveSessionUser()).then(
        (resolved) => {
          if (!sessionUserExplicitlySet) {
            sessionUser = resolved;
            sessionUserResolved = true;
          }
          return sessionUser;
        },
        (err) => {
          sessionUserPromise = null;
          throw err;
        },
      );
    }
    return (await sessionUserPromise) as T | undefined;
  }

  function set<T = unknown>(key: string, value: T): void {
    assertCanAccessPrivate('context locals');
    locals.set(key, value);
  }

  function get<T = unknown>(key: string): T | undefined {
    assertCanAccessPrivate('context locals');
    return locals.get(key) as T | undefined;
  }

  let headersSent = false;

  function markHeadersSent(): void {
    headersSent = true;
  }

  function assertHeadersMutable(): void {
    assertCanAccessPrivate('response headers');
    if (headersSent) {
      throw new Error(
        '[reknew] Cannot modify response headers or cookies after SSR streaming headers have already been flushed.',
      );
    }
  }

  function setResponseHeader(name: string, value: string): void {
    assertHeadersMutable();
    appendedHeaderNames.delete(name.toLowerCase());
    responseHeaders.set(name, value);
  }

  function appendResponseHeader(name: string, value: string): void {
    assertHeadersMutable();
    appendedHeaderNames.add(name.toLowerCase());
    responseHeaders.append(name, value);
  }

  function setCookie(name: string, value: string, options?: SetCookieOptions): void {
    assertHeadersMutable();
    responseHeaders.append('Set-Cookie', serializeSetCookie(name, value, options));
  }

  function deleteCookie(name: string, options?: Pick<SetCookieOptions, 'path' | 'domain'>): void {
    assertHeadersMutable();
    setCookie(name, '', { ...options, maxAge: 0, expires: new Date(0) });
  }

  function getResponseHeaders(): Headers {
    return responseHeaders;
  }

  return {
    requestId,
    currentScope,
    invalidatedTags,
    invalidatedKeys,
    memoizeLoader,
    fetch: memoizedFetch,
    getCookies,
    getHeaders,
    getSessionUser,
    hasExplicitSessionUser,
    resolveSessionUserAsync,
    setSessionUser,
    set,
    get,
    getLocalsMap: () => locals,
    assertCanAccessPrivate,
    setResponseHeader,
    appendResponseHeader,
    setCookie,
    deleteCookie,
    getResponseHeaders,
    getAppendedResponseHeaderNames: () => appendedHeaderNames,
    markHeadersSent,
    trackHoistedKeys,
    isHoistedKey,
    recordExecutedLoader,
    getExecutedLoaders,
  };
}

export { mergeContextResponseHeaders } from './response-headers';
