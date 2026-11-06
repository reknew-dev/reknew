import type { CacheKey, ServerCacheEntry, ServerCacheStoreAdapter } from '../types';

export interface ServerMemoryCacheOptions {
  maxMemoryBytes?: number;
  storeAdapter?: ServerCacheStoreAdapter;
}

export interface ServerMemoryCache {
  get(key: CacheKey): Promise<ServerCacheEntry | null>;
  set(key: CacheKey, entry: ServerCacheEntry): Promise<void>;
  delete(key: CacheKey): Promise<void>;
  invalidateTags(tags: string[]): Promise<void>;
  fetchOrSet(key: CacheKey, compute: () => Promise<ServerCacheEntry>): Promise<ServerCacheEntry>;
  getByteSize(): number;
  getEntryCount(): number;
  clear(): Promise<void>;
}

export function createServerMemoryCache(_options?: ServerMemoryCacheOptions): ServerMemoryCache {
  throw new Error('Not implemented');
}
