import type { ComponentType } from 'react';

export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonSerializable[];
export type JsonObject = { [key: string]: JsonSerializable | undefined };
export type JsonSerializable = JsonPrimitive | JsonArray | JsonObject;

/** Runtime schema validator compatible with Zod and custom parsers, supporting separate input and output types. */
export interface Schema<TOutput, TInput = TOutput> {
  parse(data: unknown): TOutput;
  readonly _input?: TInput;
}

export type CacheTag = string & { readonly __brand: unique symbol };
export type CacheKey = string;

export interface CacheSnapshot<TData = unknown> {
  readonly status: 'pending' | 'resolved' | 'error';
  readonly data: TData | undefined;
  readonly error: Error | undefined;
  readonly revision: number;
  readonly resolvedThenable?: Promise<TData>;
}

export interface CacheEntry<TData = unknown> {
  key: CacheKey;
  status: 'pending' | 'resolved' | 'error';
  baseData?: TData;
  error?: Error;
  etag?: string;
  tags: string[];
  scope: 'public' | 'private';
  staleAt: number;
  staleTimeMs: number;
  gcTimeMs: number;
  isRevalidating: boolean;
  lastRevalidateErrorAt: number;
  inFlightPromise?: Promise<TData>;
  snapshot: CacheSnapshot<TData>;
}

export interface ServerCacheEntry {
  jsonPayload: string;
  etag: string;
  tags: string[];
  createdAt: number;
  ttlMs: number;
}

export interface ServerCacheStoreAdapter {
  get(key: CacheKey): Promise<ServerCacheEntry | null>;
  set(key: CacheKey, entry: ServerCacheEntry): Promise<void>;
  delete(key: CacheKey): Promise<void>;
  deleteByPrefix?(prefix: string): Promise<void>;
  invalidateTags(tags: string[]): Promise<void>;
}

/** Minimal key-value storage backend required by createKvCacheAdapter. */
export interface KvCacheBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  incr(key: string): Promise<number>;
  mget?(keys: string[]): Promise<Array<string | null>>;
}

/** Options for createKvCacheAdapter. */
export interface KvCacheAdapterOptions {
  keyPrefix?: string;
}

/** Controls SSR shell caching behavior: 'all' (STATIC + SHELL), 'static-only' (STATIC only), or 'off' (disabled). Default: 'all'. */
export type SsrShellCacheMode = 'all' | 'static-only' | 'off';

export interface ReknewConfig {
  mode: 'stateful' | 'serverless';
  debug?: boolean | ReknewDebugOptions;
  cache?: {
    maxMemoryBytes?: number;
    storeAdapter?: ServerCacheStoreAdapter;
    enableLocalCache?: boolean;
  };
  /** Platform integration hooks for distributed cache storage, CDN headers, tag purging, and waitUntil. */
  platform?: PlatformAdapter;
  /** Vercel Build Output API v3 deployment configuration. */
  vercel?: VercelAdapterConfig;
  security: {
    secrets: [string, ...string[]];
    serverOnlyPackages?: string[];
    preventPublicLoaderCrossSite?: boolean;
    requireReknewRequest?: boolean;
    maxActionBodyBytes?: number;
    /** Maximum decoded args query string length for public loader GET requests. Default: 1024. */
    maxPublicLoaderArgsLength?: number;
    /** Declarative CSP directives merged onto Reknew defaults. */
    csp?: CspDirectives;
  };
  ssr?: {
    shellTimeoutMs?: number;
    cacheQueryAllowlist?: string[];
    cacheQueryIgnore?: string[];
    /** Controls SSR shell caching behavior: 'all' (STATIC + SHELL), 'static-only' (STATIC only), or 'off' (disabled). Default: 'all'. */
    shellCache?: SsrShellCacheMode;
    /** Default CDN stale-while-revalidate window in milliseconds for STATIC SSR HTML. Default: 60000. */
    staleWhileRevalidateMs?: number;
    /** Custom attributes applied to <html> and <body> elements during SSR. */
    document?: DocumentShellConfig;
  };
  images?: {
    breakpoints?: number[];
    loader?: 'built-in' | ((params: { src: string; width: number; quality: number }) => string);
    /** Allowed remote hostnames for built-in external image optimization. */
    remoteDomains?: string[];
  };
  /** Optional server runtime hooks and HTTP options consumed by `reknew start` and server adapters. */
  server?: {
    trustProxy?: boolean;
    buildId?: string;
    lang?: string;
    rootId?: string;
    cspTemplate?: string;
    getCookies?: (req: Request) => Record<string, string>;
    getHeaders?: (req: Request) => Headers;
    getSessionUser?: (req: Request) => Promise<unknown> | unknown;
    resolveUserScope?: (req: Request) => Promise<string> | string;
    resolvePostActionContext?: (
      req: Request,
      actionResult: unknown,
    ) =>
      | Promise<{ userScope?: string; contextInit?: Record<string, unknown> }>
      | { userScope?: string; contextInit?: Record<string, unknown> };
    onLog?: (event: DebugLogEvent) => void;
  };
}

/** Declarative Content-Security-Policy directives merged onto Reknew defaults. */
export interface CspDirectives {
  defaultSrc?: string[];
  scriptSrc?: string[];
  styleSrc?: string[];
  imgSrc?: string[];
  fontSrc?: string[];
  connectSrc?: string[];
  frameSrc?: string[];
  mediaSrc?: string[];
  workerSrc?: string[];
  manifestSrc?: string[];
  objectSrc?: string[];
  baseUri?: string[];
}

/** Custom attributes applied to <html> and <body> elements during SSR. */
export interface DocumentShellConfig {
  htmlAttributes?: Record<string, string>;
  bodyAttributes?: Record<string, string>;
}

/** Platform-native integration hooks for distributed caching, CDN headers, tag purging, and background tasks. */
export interface PlatformAdapter {
  readonly name: string;
  cacheStore?: ServerCacheStoreAdapter;
  formatCdnHeaders?: (meta: {
    sMaxAgeSeconds: number;
    swrSeconds?: number;
    tags: string[];
  }) => Record<string, string>;
  purgeCdnTags?: (tags: string[]) => Promise<void>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** State and controls returned by useBlocker() to guard unsaved navigation transitions. */
export interface NavigationBlocker {
  readonly state: 'unblocked' | 'blocked';
  readonly nextLocation: string | undefined;
  proceed: () => void;
  reset: () => void;
}

/** Configuration options for Vercel Build Output API v3 deployment output. */
export interface VercelAdapterConfig {
  runtime?: 'nodejs20.x' | 'nodejs22.x';
  regions?: string[];
  maxDuration?: number;
  memory?: number;
  nativeCache?: boolean;
}

export type PublicLoaderOptions<TOutput, TInput = TOutput> = {
  scope: 'public';
  schema?: Schema<TOutput, TInput>;
  cacheTag?: (args: TOutput) => CacheTag[];
  serverStaleTime?: number;
  /** Optional CDN stale-while-revalidate window in milliseconds. */
  serverSwrTime?: number;
  staleTime?: number;
  gcTime?: number;
  revalidateOnFocus?: boolean;
};

export type PrivateLoaderOptions<TOutput, TInput = TOutput> = {
  scope?: 'private';
  schema?: Schema<TOutput, TInput>;
  cacheTag?: (args: TOutput) => CacheTag[];
  serverStaleTime?: never;
  staleTime?: number;
  gcTime?: number;
  revalidateOnFocus?: boolean;
};

export type LoaderOptions<TOutput, TInput = TOutput> =
  | PublicLoaderOptions<TOutput, TInput>
  | PrivateLoaderOptions<TOutput, TInput>;

/**
 * Conditional rest-parameter tuple that makes the argument optional when `TArgs`
 * is `void`, `undefined`, `unknown`, empty object (`{}` / `Record<string, never>`),
 * or an object whose properties are all optional.
 */
export type OptionalArgsTuple<TArgs> = [TArgs] extends [never]
  ? [args?: undefined]
  : undefined extends TArgs
    ? [args?: TArgs]
    : Record<string, never> extends TArgs
      ? [args?: TArgs]
      : [args: TArgs];

export interface ClientLoaderMeta {
  scope: 'public' | 'private';
  staleTime?: number;
  gcTime?: number;
  revalidateOnFocus?: boolean;
}

export interface LoaderClientProxy<TArgs = unknown, TData = unknown> {
  readonly id: string;
  readonly options: ClientLoaderMeta;
  read(...args: OptionalArgsTuple<TArgs>): TData;
}

/**
 * Server-side loader with client reading capability.
 */
export interface ServerLoader<TArgs = unknown, TData = unknown, TValidatedArgs = TArgs> {
  (...args: OptionalArgsTuple<TArgs>): Promise<TData>;
  readonly id: string;
  readonly scope: 'public' | 'private';
  readonly options: LoaderOptions<TValidatedArgs, TArgs>;
  /** Whether the underlying loader handler accepts zero required arguments. */
  readonly acceptsZeroArgs?: boolean;
  read(...args: OptionalArgsTuple<TArgs>): TData;
}

/**
 * Common loader type unifying client proxy and server loader.
 */
export type Loader<TArgs = unknown, TData = unknown> =
  | LoaderClientProxy<TArgs, TData>
  | ServerLoader<TArgs, TData>;

/**
 * Extracts argument type from a loader.
 */
export type LoaderArgs<TLoader> = TLoader extends Loader<infer TArgs, unknown> ? TArgs : never;

/**
 * Extracts data type from a loader.
 */
export type LoaderData<TLoader> = TLoader extends Loader<unknown, infer TData> ? TData : never;

/**
 * Infers route params record typed against loader args keys.
 */
export type InferRouteParams<TArgs> = [TArgs] extends [Record<string, unknown>]
  ? { [K in keyof TArgs & string]: string } & Record<string, string>
  : Record<string, string>;

/**
 * Options for declaring a server action.
 */
export interface ServerActionOptions<TOutput = unknown, TInput = TOutput> {
  id?: string;
  schema?: Schema<TOutput, TInput>;
}

/**
 * Server-side action function with metadata.
 */
export interface ServerAction<TArgs = unknown, TResult = unknown, TValidatedArgs = TArgs> {
  (...args: OptionalArgsTuple<TArgs>): Promise<TResult>;
  readonly id: string;
  readonly schema?: Schema<TValidatedArgs, TArgs>;
}

export interface ActionClientProxy<TArgs = unknown, TResult = unknown> {
  readonly id: string;
  (...args: OptionalArgsTuple<TArgs>): Promise<TResult>;
}

export interface UseActionOptions<TArgs = unknown, TResult = unknown> {
  optimistic?: (args: TArgs, cache: CacheClient) => void;
  onSuccess?: (result: TResult) => void;
  onError?: (error: Error) => void;
}

export interface UseActionResult<TArgs = unknown, TResult = unknown> {
  execute: (...args: OptionalArgsTuple<TArgs>) => Promise<TResult>;
  isPending: boolean;
  data: TResult | undefined;
  error: Error | undefined;
  reset: () => void;
}

export interface ActionRequestPayload<TArgs = unknown> {
  args: TArgs;
  activeLoaders: Array<{ loaderId: string; args: unknown }>;
}

export interface ActionResponsePayload<TResult = unknown> {
  userScope?: string;
  actionResult?: TResult;
  updatedLoaders?: Record<
    string,
    {
      data: unknown;
      etag?: string;
      tags?: string[];
      scope?: 'public' | 'private';
      staleTime?: number;
      serverStaleTime?: number;
    }
  >;
  invalidatedTags?: string[];
  invalidatedKeys?: string[];
  rev?: string;
}

export interface CacheClient {
  getEntry<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): CacheEntry<TData> | undefined;
  getData<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): TData | undefined;
  setData<TArgs, TData>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
    updater: NoInfer<TData> | ((prev: NoInfer<TData> | undefined) => NoInfer<TData> | undefined),
  ): void;
  fetch<TArgs, TData>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
    opts?: { force?: boolean },
  ): Promise<TData>;
  prefetch<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): Promise<void> | void;
  invalidate(target: CacheTag | Loader<unknown, unknown>, args?: unknown): Promise<void>;
  subscribe<TArgs>(loader: Loader<TArgs, unknown>, args: TArgs, listener: () => void): () => void;
}

export interface RedirectEnvelope {
  readonly $type: 'redirect';
  readonly location: string;
  readonly status?: number;
}

export interface NotFoundEnvelope {
  readonly $type: 'notFound';
}

export interface ErrorEnvelope {
  readonly $type: 'error';
  readonly message: string;
  readonly code?: string;
}

export type ControlEnvelope = RedirectEnvelope | NotFoundEnvelope | ErrorEnvelope;

export interface OptimisticOverlay<TData = unknown> {
  readonly id: string;
  readonly updater: (prev: TData | undefined) => TData;
}

export interface DataCacheOptions {
  userScope?: string;
  maxInactiveEntries?: number;
  defaultGcTimeMs?: number;
  onUserScopeChange?: (newScope: string, prevScope?: string) => void;
  fetcher?: (
    loaderId: string,
    args: unknown,
    opts: { etag?: string; scope: 'public' | 'private'; rev?: string },
  ) => Promise<{
    data?: unknown;
    etag?: string;
    tags?: string[];
    serverRemainingTtlMs?: number;
    status: number;
  }>;
  suspendOnMissing?: boolean;
  disableGc?: boolean;
  batchSchedulerOptions?: BatchSchedulerOptions;
}

export interface DataCache extends CacheClient {
  getMemoizedKey(loaderId: string, args: unknown): CacheKey;
  getSnapshot<TData = unknown>(key: CacheKey): CacheSnapshot<TData>;
  subscribeKey(key: CacheKey, listener: () => void): () => void;
  getOrCreatePromise<TData = unknown>(
    loader: LoaderClientProxy<unknown, TData>,
    args: unknown,
    key: CacheKey,
    options?: { isPrefetch?: boolean },
  ): Promise<TData>;
  checkAndRevalidateIfStale<TArgs, TData>(
    loader: LoaderClientProxy<TArgs, TData>,
    args: TArgs,
    key: CacheKey,
  ): void;
  clearInitialRevalidateSkips(): void;
  applyOptimistic<TData = unknown>(
    key: CacheKey,
    updater: (prev: TData | undefined) => TData,
  ): () => void;
  applyActionSuccess(
    updatedLoaders: Record<
      CacheKey,
      {
        data: unknown;
        etag?: string;
        tags?: string[];
        scope?: 'public' | 'private';
        staleTime?: number;
        serverStaleTime?: number;
      }
    >,
    invalidatedTags: string[],
    rev?: string,
    clearAllOverlays?: boolean,
    removeOverlayIds?: ReadonlySet<string>,
    invalidatedKeys?: string[],
  ): void;
  clearErrorEntries?(keyPrefix?: string): void;
  setEphemeralControlEnvelope?(key: CacheKey, envelope: ControlEnvelope): void;
  addRevisionToken(token: string, tags: string[], expireAt?: number): void;
  getRevisionTokenForTags(tags: string[]): string | undefined;
  touchEntry(key: CacheKey, serverRemainingTtlMs?: number): void;
  setEntryData<TData = unknown>(
    key: CacheKey,
    data: TData,
    meta?: {
      etag?: string;
      tags?: string[];
      serverRemainingTtlMs?: number;
      scope?: 'public' | 'private';
      staleTime?: number;
      gcTime?: number;
      hydrated?: boolean;
    },
  ): void;
  setEntryError(key: CacheKey, error: Error): void;
  clearPrivateCache(newUserScope?: string): void;
  getUserScope(): string | undefined;
  setUserScope(scope: string): void;
  hydrateUserScope(scope: string): void;
  subscribeUserScope?(listener: (newScope: string, prevScope?: string) => void): () => void;
  setSuspendOnMissing(enabled: boolean, options?: { flushPending?: boolean }): void;
  getBatchScheduler?(): BatchScheduler;
  getActionTargetKeys?(): CacheKey[];
  trackHoistedKeys?(keys: Iterable<CacheKey>): void;
  isHoistedKey?(key: CacheKey): boolean;
  markUnhoistedKey?(key: CacheKey): void;
  getUnhoistedKeys?(): Set<CacheKey>;
  dumpInitialData(
    entries: Array<{
      key: CacheKey;
      data: unknown;
      etag?: string;
      tags?: string[];
      staleAt?: number;
      scope?: 'public' | 'private';
    }>,
  ): void;
}

export interface BatchRequestItem {
  loaderId: string;
  args: unknown;
  etag?: string;
}

/**
 * Result of a single loader execution in a batch request.
 */
export interface BatchItemResult<T = unknown> {
  data?: T;
  etag?: string;
  tags?: string[];
  status: number;
}

/**
 * Options for configuring the client batch scheduler.
 */
export interface BatchSchedulerOptions {
  maxBatchSize?: number;
  delayMs?: number;
  warnOnWaterfall?: boolean;
}

/**
 * Client batch scheduler for coalescing private loader requests.
 */
export interface BatchScheduler {
  schedule(item: BatchRequestItem): Promise<unknown>;
  scheduleDetailed(item: BatchRequestItem): Promise<BatchItemResult>;
  flush(): Promise<void>;
  getQueueLength(): number;
}

export interface BatchResponsePayload {
  userScope?: string;
  notModified?: string[];
  updated?: Record<
    string,
    {
      data: unknown;
      etag?: string;
      tags?: string[];
    }
  >;
  errors?: Record<string, { message: string }>;
}

/**
 * Script element entry declared in HeadMetadata.
 */
export type HeadScriptEntry =
  | {
      type: 'application/ld+json';
      json: unknown;
      id?: string;
    }
  | {
      src: string;
      async?: boolean;
      defer?: boolean;
      id?: string;
    }
  | {
      inline: string;
      id?: string;
    };

/**
 * Metadata tags for the document head.
 */
export interface HeadMetadata {
  title?: string;
  titleTemplate?: string;
  meta?: Array<Record<string, string | undefined>>;
  links?: Array<Record<string, string | undefined>>;
  preloadImages?: string[];
  scripts?: HeadScriptEntry[];
}

/**
 * Head declaration created by createHead.
 */
export interface HeadDefinition<TArgs = unknown, TData = unknown> {
  loader?: ServerLoader<TArgs, TData>;
  getArgs?: (context: { params: InferRouteParams<TArgs>; searchParams: URLSearchParams }) => TArgs;
  resolve: (context: {
    data?: TData;
    params: InferRouteParams<TArgs>;
    searchParams: URLSearchParams;
  }) => HeadMetadata | Promise<HeadMetadata>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous route loaders
export type AnyServerLoader = ServerLoader<any, any>;

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous head definitions
export type AnyHeadDefinition = HeadDefinition<any, any>;

/** Explicit loader preload entry returned by an optional route `export const preload` function. */
export interface RoutePreloadItem {
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous typed loaders
  loader: Loader<any, any>;
  args?: unknown;
}

/** Optional route-level preload escape hatch for dynamic arguments that cannot be statically hoisted. */
export type RoutePreloadFunction = (context: {
  params: Record<string, string>;
  searchParams: URLSearchParams;
}) => RoutePreloadItem[];

/**
 * Matched route information in the SSR router.
 */
export interface MatchedRoute {
  id: string;
  pattern: string;
  params: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic route components
  component: ComponentType<any>;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic layout components
  layout?: ComponentType<any>;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic nested layout components
  layouts?: Array<ComponentType<any>>;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic loading components
  loading?: ComponentType<any>;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic error components
  error?: ComponentType<any>;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic not-found components
  notFound?: ComponentType<any>;
  notFoundHead?: AnyHeadDefinition;
  layoutHeads?: AnyHeadDefinition[];
  head?: AnyHeadDefinition;
  heads?: AnyHeadDefinition[];
  loaders?: AnyServerLoader[];
  preloadLoaders?: RoutePreloadFunction;
  preloadChunk?: () => Promise<unknown>;
  chunks?: string[];
  layoutChunks?: string[];
}

/** Supported HTTP methods for API route handlers. */
export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

/** Context object passed as the second argument to an API route handler. */
export interface ApiRouteContext {
  params: Record<string, string>;
  searchParams: URLSearchParams;
}

/** Handler function exported by an API route module. */
export type ApiRouteHandler = (
  request: Request,
  context: ApiRouteContext,
) => Response | Promise<Response>;

/** Map of HTTP method handlers exported by an API route module. */
export type ApiRouteHandlers = Partial<Record<HttpMethod, ApiRouteHandler>>;

/** Compiled API route entry stored in the runtime RouteManifest. */
export interface ApiRouteEntry {
  id: string;
  pattern: string;
  handlers: ApiRouteHandlers;
}

/** Matched API route result with extracted URL parameters. */
export interface MatchedApiRoute extends ApiRouteEntry {
  params: Record<string, string>;
}

/** Optional matcher configuration exported by app/middleware.ts. */
export interface MiddlewareConfig {
  matcher?: string | string[];
}

/** Context argument passed to app/middleware.ts. */
export interface MiddlewareContext {
  next: () => Promise<Response>;
  /** Rewrites the request internally to another pathname/URL without sending an HTTP redirect. */
  rewrite: (target: string | URL) => Promise<Response>;
  requestId: string;
  getCookies: () => Record<string, string>;
  getSessionUser: <T = unknown>() => T | undefined;
  resolveSessionUser: <T = unknown>() => Promise<T | undefined>;
  setSessionUser: (user: unknown) => void;
  set: <T = unknown>(key: string, value: T) => void;
  get: <T = unknown>(key: string) => T | undefined;
  setCookie: (name: string, value: string, options?: Record<string, unknown>) => void;
  deleteCookie: (name: string, options?: { path?: string; domain?: string }) => void;
  setResponseHeader: (name: string, value: string) => void;
  appendResponseHeader: (name: string, value: string) => void;
}

/** Server-only HTTP middleware function exported as default from app/middleware.ts. */
export type MiddlewareFunction = (
  request: Request,
  context: MiddlewareContext,
) => Response | Promise<Response>;

/** Runtime middleware entry attached to RouteManifest. */
export interface MiddlewareDefinition {
  handler: MiddlewareFunction;
  config?: MiddlewareConfig;
}

/**
 * Route manifest for SSR and routing.
 */
export interface RouteManifest {
  routes: Array<{
    id: string;
    pattern: string;
    // biome-ignore lint/suspicious/noExplicitAny: dynamic route components
    component: ComponentType<any>;
    // biome-ignore lint/suspicious/noExplicitAny: dynamic layout components
    layout?: ComponentType<any>;
    // biome-ignore lint/suspicious/noExplicitAny: dynamic nested layout components
    layouts?: Array<ComponentType<any>>;
    // biome-ignore lint/suspicious/noExplicitAny: dynamic loading components
    loading?: ComponentType<any>;
    // biome-ignore lint/suspicious/noExplicitAny: dynamic error components
    error?: ComponentType<any>;
    // biome-ignore lint/suspicious/noExplicitAny: dynamic not-found components
    notFound?: ComponentType<any>;
    notFoundHead?: AnyHeadDefinition;
    layoutHeads?: AnyHeadDefinition[];
    head?: AnyHeadDefinition;
    heads?: AnyHeadDefinition[];
    loaders?: AnyServerLoader[];
    preloadLoaders?: RoutePreloadFunction;
    preloadChunk?: () => Promise<unknown>;
    chunks?: string[];
    layoutChunks?: string[];
  }>;
  match: (pathname: string) => MatchedRoute | null;
  apiRoutes?: ApiRouteEntry[];
  matchApi?: (pathname: string) => MatchedApiRoute | null;
  middleware?: MiddlewareDefinition;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic root layout component
  rootLayout?: ComponentType<any>;
  rootLayoutHead?: AnyHeadDefinition;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic root not-found component
  notFound?: ComponentType<any>;
  notFoundHead?: AnyHeadDefinition;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic root error component
  error?: ComponentType<any>;
}

/**
 * Fine-grained debug logging options for server and client telemetry.
 */
export interface ReknewDebugOptions {
  ssr?: boolean;
  hydrate?: boolean;
  prefetch?: boolean;
  csr?: boolean;
  action?: boolean;
}

/**
 * Execution and cache status of a loader during SSR, client hydration, or action execution.
 */
export type DebugLoaderStatus = 'CACHED' | 'HIT' | 'MISS' | 'SWR';

/**
 * Log entry representing the state of an individual loader.
 */
export interface DebugLoaderLogEntry {
  scope: 'public' | 'private';
  name: string;
  args?: Record<string, unknown>;
  status: DebugLoaderStatus;
  durationMs?: number;
  ttlSeconds?: number;
  tags?: string[];
  waterfall?: boolean | 'unhoisted';
}

/**
 * Group of chunks loaded with their cache status and load duration.
 */
export interface DebugChunkLogGroup {
  status: 'CACHED' | 'HIT' | 'MISS';
  names: string[];
  durationMs?: number;
}

/**
 * Log event emitted by the SSR rendering pipeline.
 */
export interface DebugSsrLogEvent {
  kind: 'ssr';
  mode: 'STATIC' | 'SHELL' | 'DYNAMIC';
  path: string;
  status?: 'HIT' | 'MISS';
  shellStatus?: 'HIT' | 'MISS';
  durationMs?: number;
  shellDurationMs?: number;
  totalDurationMs?: number;
  ttlSeconds?: number;
  loaders?: DebugLoaderLogEntry[];
}

/**
 * Log event emitted by a server action execution.
 */
export interface DebugActionLogEvent {
  kind: 'action';
  name: string;
  args?: Record<string, unknown>;
  durationMs: number;
  invalidate?: string[];
  loaders?: DebugLoaderLogEntry[];
}

/**
 * Client-side log event emitted during hydration, prefetch, or CSR navigation.
 */
export interface DebugClientLogEvent {
  kind: 'client';
  type: 'Hydrate' | 'Prefetch' | 'CSR';
  path: string;
  trigger?: 'viewport' | 'intent';
  durationMs?: number;
  chunks?: DebugChunkLogGroup[];
  loaders?: DebugLoaderLogEntry[];
}

/**
 * Union of server and client debug log events.
 */
export type DebugLogEvent = DebugSsrLogEvent | DebugActionLogEvent | DebugClientLogEvent;

/**
 * Interface for the Reknew unified debug logger.
 */
export interface DebugLogger {
  log(event: DebugLogEvent): void;
  format(event: DebugLogEvent): string;
  isEnabled(area: keyof ReknewDebugOptions): boolean;
}

/**
 * Options for creating a signed short-lived revision token.
 */
export interface CreateRevisionTokenOptions {
  expireAt?: number;
  userScope?: string;
  invalidatedTags: string[];
  secret: string;
}

/**
 * Options for verifying a signed short-lived revision token.
 */
export interface VerifyRevisionTokenOptions {
  token: string;
  expectedUserScope?: string;
  loaderTags?: string[];
  secrets: string[];
  now?: number;
}

/**
 * Verification result of a signed revision token.
 */
export interface VerifyRevisionTokenResult {
  valid: boolean;
  expireAt?: number;
  tags?: string[];
  reason?:
    | 'expired'
    | 'invalid_format'
    | 'invalid_signature'
    | 'mismatched_scope'
    | 'unmatched_tags';
}

/**
 * Module-augmentable route map generated into .reknew/routes.d.ts.
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by generated .reknew/routes.d.ts
export interface ReknewRouteMap {}

/**
 * Module-augmentable route path configuration generated into .reknew/routes.d.ts.
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by generated .reknew/routes.d.ts
export interface ReknewRouteConfig {}

/**
 * Typed application route path derived from ReknewRouteConfig or ReknewRouteMap when generated.
 */
export type AppRoutePath = ReknewRouteConfig extends { validPath: infer P extends string }
  ? P
  : keyof ReknewRouteMap extends never
    ? string
    : keyof ReknewRouteMap;
