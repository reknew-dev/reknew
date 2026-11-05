export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonSerializable[];
export type JsonObject = { [key: string]: JsonSerializable | undefined };
export type JsonSerializable = JsonPrimitive | JsonArray | JsonObject;

export interface Schema<TInput> {
  parse(data: unknown): TInput;
}

export type CacheTag = string & { readonly __brand: unique symbol };
export type CacheKey = string;

export interface CacheSnapshot<TData = unknown> {
  readonly status: 'pending' | 'resolved' | 'error';
  readonly data: TData | undefined;
  readonly error: Error | undefined;
  readonly revision: number;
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
  invalidateTags(tags: string[]): Promise<void>;
}

export interface ReknewConfig {
  mode: 'stateful' | 'serverless';
  cache?: {
    maxMemoryBytes?: number;
    storeAdapter?: ServerCacheStoreAdapter;
  };
  security: {
    secrets: [string, ...string[]];
    serverOnlyPackages?: string[];
  };
  images?: {
    breakpoints?: number[];
    loader?: 'built-in' | ((params: { src: string; width: number; quality: number }) => string);
  };
}

export type PublicLoaderOptions<TArgs> = {
  scope: 'public';
  schema: Schema<TArgs>;
  cacheTag?: (args: TArgs) => CacheTag[];
  serverStaleTime?: number;
  staleTime?: number;
  gcTime?: number;
  revalidateOnFocus?: boolean;
};

export type PrivateLoaderOptions<TArgs> = {
  scope?: 'private';
  schema: Schema<TArgs>;
  cacheTag?: (args: TArgs) => CacheTag[];
  serverStaleTime?: never;
  staleTime?: number;
  gcTime?: number;
  revalidateOnFocus?: boolean;
};

export type LoaderOptions<TArgs> = PublicLoaderOptions<TArgs> | PrivateLoaderOptions<TArgs>;

export interface ClientLoaderMeta {
  scope: 'public' | 'private';
  staleTime: number;
  gcTime: number;
  revalidateOnFocus: boolean;
}

export interface LoaderClientProxy<TArgs = unknown, TData = unknown> {
  readonly id: string;
  readonly options: ClientLoaderMeta;
  read(args: TArgs): TData;
}

export interface ActionClientProxy<TArgs = unknown, TResult = unknown> {
  readonly id: string;
  (args: TArgs): Promise<TResult>;
}

export type Loader<TArgs = unknown, TData = unknown> = LoaderClientProxy<TArgs, TData>;

export interface CacheClient {
  getEntry<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): CacheEntry<TData> | undefined;
  getData<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): TData | undefined;
  setData<TArgs, TData>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
    updater: TData | ((prev: TData | undefined) => TData),
  ): void;
  fetch<TArgs, TData>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
    opts?: { force?: boolean },
  ): Promise<TData>;
  prefetch<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): void;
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
