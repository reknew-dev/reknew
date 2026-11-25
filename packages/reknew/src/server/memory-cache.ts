import type { CacheKey, ServerCacheEntry, ServerCacheStoreAdapter } from '../types';

export interface ServerMemoryCacheOptions {
  maxMemoryBytes?: number;
  storeAdapter?: ServerCacheStoreAdapter;
  enableLocalCache?: boolean;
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

interface InternalEntry {
  entry: ServerCacheEntry;
  byteSize: number;
}

const DEFAULT_MAX_MEMORY_BYTES = 100 * 1024 * 1024;
const encoder = new TextEncoder();

function estimateByteSize(entry: ServerCacheEntry): number {
  return encoder.encode(entry.jsonPayload).length + entry.etag.length + 32;
}

export function createServerMemoryCache(options?: ServerMemoryCacheOptions): ServerMemoryCache {
  const maxBytes = options?.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES;
  const storeAdapter = options?.storeAdapter;
  const useLocalCache = options?.enableLocalCache ?? !storeAdapter;

  const entries = new Map<CacheKey, InternalEntry>();
  const tagToKeys = new Map<string, Set<CacheKey>>();
  const inFlightMap = new Map<CacheKey, Promise<ServerCacheEntry>>();
  let totalBytes = 0;

  function removeKeyFromTags(key: CacheKey, tags: string[]): void {
    for (const tag of tags) {
      const set = tagToKeys.get(tag);
      if (set) {
        set.delete(key);
        if (set.size === 0) {
          tagToKeys.delete(tag);
        }
      }
    }
  }

  function addKeyToTags(key: CacheKey, tags: string[]): void {
    for (const tag of tags) {
      let set = tagToKeys.get(tag);
      if (!set) {
        set = new Set();
        tagToKeys.set(tag, set);
      }
      set.add(key);
    }
  }

  function deleteMemoryEntry(key: CacheKey): boolean {
    const existing = entries.get(key);
    if (!existing) {
      return false;
    }
    entries.delete(key);
    totalBytes -= existing.byteSize;
    removeKeyFromTags(key, existing.entry.tags);
    return true;
  }

  function evictOldest(): void {
    const oldestKey = entries.keys().next().value;
    if (oldestKey !== undefined) {
      deleteMemoryEntry(oldestKey);
    }
  }

  function setMemoryEntry(key: CacheKey, entry: ServerCacheEntry): void {
    deleteMemoryEntry(key);

    const byteSize = estimateByteSize(entry);

    while (entries.size > 0 && totalBytes + byteSize > maxBytes) {
      evictOldest();
    }

    entries.set(key, { entry, byteSize });
    totalBytes += byteSize;
    addKeyToTags(key, entry.tags);
  }

  async function get(key: CacheKey): Promise<ServerCacheEntry | null> {
    const now = Date.now();

    if (useLocalCache) {
      const internal = entries.get(key);
      if (internal) {
        if (now >= internal.entry.createdAt + internal.entry.ttlMs) {
          deleteMemoryEntry(key);
        } else {
          entries.delete(key);
          entries.set(key, internal);
          return internal.entry;
        }
      }
    }

    if (storeAdapter) {
      const adapterEntry = await storeAdapter.get(key);
      if (adapterEntry) {
        if (now < adapterEntry.createdAt + adapterEntry.ttlMs) {
          if (useLocalCache) {
            setMemoryEntry(key, adapterEntry);
          }
          return adapterEntry;
        }
      }
    }

    return null;
  }

  async function set(key: CacheKey, entry: ServerCacheEntry): Promise<void> {
    if (useLocalCache) {
      setMemoryEntry(key, entry);
    }
    if (storeAdapter) {
      await storeAdapter.set(key, entry);
    }
  }

  async function remove(key: CacheKey): Promise<void> {
    if (useLocalCache) {
      deleteMemoryEntry(key);
    }
    if (storeAdapter) {
      await storeAdapter.delete(key);
    }
  }

  async function invalidateTags(tags: string[]): Promise<void> {
    if (useLocalCache) {
      const keysToDelete = new Set<CacheKey>();
      for (const tag of tags) {
        const matched = tagToKeys.get(tag);
        if (matched) {
          for (const k of matched) {
            keysToDelete.add(k);
          }
        }
      }

      for (const key of keysToDelete) {
        deleteMemoryEntry(key);
      }
    }

    if (storeAdapter) {
      await storeAdapter.invalidateTags(tags);
    }
  }

  async function fetchOrSet(
    key: CacheKey,
    compute: () => Promise<ServerCacheEntry>,
  ): Promise<ServerCacheEntry> {
    const inFlight = inFlightMap.get(key);
    if (inFlight) {
      return inFlight;
    }

    let promise!: Promise<ServerCacheEntry>;
    promise = (async () => {
      try {
        const cached = await get(key);
        if (cached) {
          return cached;
        }
        const result = await compute();
        await set(key, result);
        return result;
      } finally {
        if (inFlightMap.get(key) === promise) {
          inFlightMap.delete(key);
        }
      }
    })();

    inFlightMap.set(key, promise);
    return promise;
  }

  function getByteSize(): number {
    return totalBytes;
  }

  function getEntryCount(): number {
    return entries.size;
  }

  async function clear(): Promise<void> {
    entries.clear();
    tagToKeys.clear();
    inFlightMap.clear();
    totalBytes = 0;
  }

  return {
    get,
    set,
    delete: remove,
    invalidateTags,
    fetchOrSet,
    getByteSize,
    getEntryCount,
    clear,
  };
}
