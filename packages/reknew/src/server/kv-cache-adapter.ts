import { isFullCacheKey, parseCacheKey } from '../runtime/cache/canonical-json';
import type {
  CacheKey,
  KvCacheAdapterOptions,
  KvCacheBackend,
  ServerCacheEntry,
  ServerCacheStoreAdapter,
} from '../types';

interface StoredKvPayload {
  entry: ServerCacheEntry;
  tagVersions: Record<string, number>;
  prefixVersions: Record<string, number>;
}

function extractLoaderPrefix(key: string): string | null {
  if (isFullCacheKey(key)) {
    const { loaderId } = parseCacheKey(key);
    return loaderId.length > 0 ? `${loaderId}:` : null;
  }
  const sepIdx = key.indexOf(':');
  return sepIdx > 0 ? key.slice(0, sepIdx + 1) : null;
}

function parseVersionValue(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Creates a distributed O(1) tag-versioned ServerCacheStoreAdapter backed by any KV/Redis store.
 */
export function createKvCacheAdapter(
  backend: KvCacheBackend,
  options?: KvCacheAdapterOptions,
): ServerCacheStoreAdapter {
  const prefix = options?.keyPrefix ?? 'reknew:';
  const dataKeyFor = (key: string): string => `${prefix}d:${key}`;
  const tagVersionKeyFor = (tag: string): string => `${prefix}tv:${tag}`;
  const prefixVersionKeyFor = (prefixStr: string): string => `${prefix}pv:${prefixStr}`;

  const readVersions = async (keys: string[]): Promise<number[]> => {
    if (keys.length === 0) {
      return [];
    }
    if (backend.mget) {
      const rawValues = await backend.mget(keys);
      return keys.map((_, index) => parseVersionValue(rawValues[index]));
    }
    const rawValues = await Promise.all(keys.map((k) => backend.get(k)));
    return rawValues.map((v) => parseVersionValue(v));
  };

  return {
    async get(key: CacheKey): Promise<ServerCacheEntry | null> {
      const rawPayload = await backend.get(dataKeyFor(key));
      if (!rawPayload) {
        return null;
      }

      let parsed: StoredKvPayload;
      try {
        parsed = JSON.parse(rawPayload) as StoredKvPayload;
      } catch {
        return null;
      }

      if (!parsed || typeof parsed !== 'object' || !parsed.entry) {
        return null;
      }

      if (parsed.entry.createdAt + parsed.entry.ttlMs <= Date.now()) {
        return null;
      }

      const tagEntries = Object.entries(parsed.tagVersions ?? {});
      const prefixEntries = Object.entries(parsed.prefixVersions ?? {});
      if (tagEntries.length === 0 && prefixEntries.length === 0) {
        return parsed.entry;
      }

      const versionKeys = [
        ...tagEntries.map(([tag]) => tagVersionKeyFor(tag)),
        ...prefixEntries.map(([prefixStr]) => prefixVersionKeyFor(prefixStr)),
      ];
      const currentVersions = await readVersions(versionKeys);

      for (let i = 0; i < tagEntries.length; i++) {
        const expected = tagEntries[i]?.[1] ?? 0;
        const current = currentVersions[i] ?? 0;
        if (current > expected) {
          return null;
        }
      }

      for (let i = 0; i < prefixEntries.length; i++) {
        const expected = prefixEntries[i]?.[1] ?? 0;
        const current = currentVersions[tagEntries.length + i] ?? 0;
        if (current > expected) {
          return null;
        }
      }

      return parsed.entry;
    },

    async set(key: CacheKey, entry: ServerCacheEntry): Promise<void> {
      const uniqueTags = Array.from(new Set(entry.tags));
      const loaderPrefix = extractLoaderPrefix(key);
      const prefixes = loaderPrefix ? [loaderPrefix] : [];
      const versionKeys = [
        ...uniqueTags.map((tag) => tagVersionKeyFor(tag)),
        ...prefixes.map((prefixStr) => prefixVersionKeyFor(prefixStr)),
      ];
      const versions = await readVersions(versionKeys);

      const tagVersions: Record<string, number> = {};
      for (let i = 0; i < uniqueTags.length; i++) {
        const tag = uniqueTags[i];
        if (tag !== undefined) {
          tagVersions[tag] = versions[i] ?? 0;
        }
      }

      const prefixVersions: Record<string, number> = {};
      for (let i = 0; i < prefixes.length; i++) {
        const prefixStr = prefixes[i];
        if (prefixStr !== undefined) {
          prefixVersions[prefixStr] = versions[uniqueTags.length + i] ?? 0;
        }
      }

      const ttlSeconds = Math.max(
        1,
        Math.ceil((entry.createdAt + entry.ttlMs - Date.now()) / 1000),
      );
      const payload: StoredKvPayload = {
        entry,
        tagVersions,
        prefixVersions,
      };
      await backend.set(dataKeyFor(key), JSON.stringify(payload), ttlSeconds);
    },

    async delete(key: CacheKey): Promise<void> {
      await backend.del(dataKeyFor(key));
    },

    async deleteByPrefix(prefixStr: string): Promise<void> {
      await backend.incr(prefixVersionKeyFor(prefixStr));
    },

    async invalidateTags(tags: string[]): Promise<void> {
      const uniqueTags = Array.from(new Set(tags));
      if (uniqueTags.length === 0) {
        return;
      }
      await Promise.all(uniqueTags.map((tag) => backend.incr(tagVersionKeyFor(tag))));
    },
  };
}
