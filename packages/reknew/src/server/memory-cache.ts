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
  deleteByPrefix(prefix: string): Promise<void>;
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
  const deletedKeySeq = new Map<CacheKey, number>();
  const deletedPrefixSeq = new Map<string, number>();
  const invalidatedTagSeq = new Map<string, number>();
  let evictedDelSeqFloor = 0;
  let evictedPrefixSeqFloor = 0;
  let evictedTagSeqFloor = 0;
  let mutationSeq = 0;
  let clearSeq = 0;
  let totalBytes = 0;

  function isKeyDeletedSince(key: CacheKey, sinceSeq: number): boolean {
    if ((deletedKeySeq.get(key) ?? evictedDelSeqFloor) > sinceSeq) {
      return true;
    }
    if (evictedPrefixSeqFloor > sinceSeq) {
      return true;
    }
    for (const [prefix, seq] of deletedPrefixSeq.entries()) {
      if (seq > sinceSeq && key.startsWith(prefix)) {
        return true;
      }
    }
    return false;
  }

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
    const now = Date.now();
    if (entry.ttlMs <= 0 || now >= entry.createdAt + entry.ttlMs) {
      deleteMemoryEntry(key);
      return;
    }

    const byteSize = estimateByteSize(entry);
    if (byteSize > maxBytes) {
      deleteMemoryEntry(key);
      return;
    }

    deleteMemoryEntry(key);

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
      const startSeq = mutationSeq;
      const startClearSeq = clearSeq;
      const adapterEntry = await storeAdapter.get(key);
      if (adapterEntry) {
        if (now < adapterEntry.createdAt + adapterEntry.ttlMs) {
          const isStaleByMutation =
            clearSeq !== startClearSeq ||
            isKeyDeletedSince(key, startSeq) ||
            adapterEntry.tags.some(
              (t) => (invalidatedTagSeq.get(t) ?? evictedTagSeqFloor) > startSeq,
            );
          if (useLocalCache && !isStaleByMutation) {
            setMemoryEntry(key, adapterEntry);
          }
          return isStaleByMutation ? null : adapterEntry;
        }
      }
    }

    return null;
  }

  async function set(key: CacheKey, entry: ServerCacheEntry): Promise<void> {
    if (entry.ttlMs <= 0 || Date.now() >= entry.createdAt + entry.ttlMs) {
      await remove(key);
      return;
    }
    mutationSeq += 1;
    if (useLocalCache) {
      setMemoryEntry(key, entry);
    }
    if (storeAdapter) {
      await storeAdapter.set(key, entry);
    }
  }

  const MAX_SEQ_TRACK_ENTRIES = 5_000;

  function setBoundedSeq(map: Map<string, number>, key: string, seq: number): number {
    map.delete(key);
    map.set(key, seq);
    if (map.size > MAX_SEQ_TRACK_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) {
        const evictedSeq = map.get(oldest) ?? 0;
        map.delete(oldest);
        return evictedSeq;
      }
    }
    return 0;
  }

  async function remove(key: CacheKey): Promise<void> {
    mutationSeq += 1;
    evictedDelSeqFloor = Math.max(
      evictedDelSeqFloor,
      setBoundedSeq(deletedKeySeq, key, mutationSeq),
    );
    inFlightMap.delete(key);
    if (useLocalCache) {
      deleteMemoryEntry(key);
    }
    if (storeAdapter) {
      await storeAdapter.delete(key);
    }
  }

  async function invalidateTags(tags: string[]): Promise<void> {
    mutationSeq += 1;
    for (const tag of tags) {
      evictedTagSeqFloor = Math.max(
        evictedTagSeqFloor,
        setBoundedSeq(invalidatedTagSeq, tag, mutationSeq),
      );
    }
    if (tags.length > 0) {
      inFlightMap.clear();
    }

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

  async function deleteByPrefix(prefix: string): Promise<void> {
    mutationSeq += 1;
    evictedPrefixSeqFloor = Math.max(
      evictedPrefixSeqFloor,
      setBoundedSeq(deletedPrefixSeq, prefix, mutationSeq),
    );
    if (useLocalCache) {
      const matchingKeys: CacheKey[] = [];
      for (const k of entries.keys()) {
        if (k.startsWith(prefix)) {
          matchingKeys.push(k);
        }
      }
      for (const k of matchingKeys) {
        deleteMemoryEntry(k);
        evictedDelSeqFloor = Math.max(
          evictedDelSeqFloor,
          setBoundedSeq(deletedKeySeq, k, mutationSeq),
        );
      }
    }
    for (const k of Array.from(inFlightMap.keys())) {
      if (k.startsWith(prefix)) {
        inFlightMap.delete(k);
        evictedDelSeqFloor = Math.max(
          evictedDelSeqFloor,
          setBoundedSeq(deletedKeySeq, k, mutationSeq),
        );
      }
    }
    if (storeAdapter?.deleteByPrefix) {
      await storeAdapter.deleteByPrefix(prefix);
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

    const startSeq = mutationSeq;
    const startClearSeq = clearSeq;

    let promise!: Promise<ServerCacheEntry>;
    promise = (async () => {
      try {
        const cached = await get(key);
        if (cached) {
          return cached;
        }
        const result = await compute();
        const isStale =
          clearSeq !== startClearSeq ||
          isKeyDeletedSince(key, startSeq) ||
          result.tags.some((t) => (invalidatedTagSeq.get(t) ?? evictedTagSeqFloor) > startSeq);
        if (!isStale) {
          await set(key, result);
        }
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
    mutationSeq += 1;
    clearSeq += 1;
    entries.clear();
    tagToKeys.clear();
    inFlightMap.clear();
    deletedKeySeq.clear();
    deletedPrefixSeq.clear();
    invalidatedTagSeq.clear();
    evictedDelSeqFloor = 0;
    evictedPrefixSeqFloor = 0;
    evictedTagSeqFloor = 0;
    totalBytes = 0;
  }

  return {
    get,
    set,
    delete: remove,
    deleteByPrefix,
    invalidateTags,
    fetchOrSet,
    getByteSize,
    getEntryCount,
    clear,
  };
}
