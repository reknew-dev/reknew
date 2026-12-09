import { isFullCacheKey, parseCacheKey } from '../../runtime/cache/canonical-json';
import type { CacheKey, PlatformAdapter, ServerCacheEntry } from '../../types';

/** Structural type matching Vercel Runtime Cache (`@vercel/functions` `getCache()`). */
export interface VercelRuntimeCacheLike {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) => Promise<void>;
  delete: (key: string) => Promise<void>;
  expireTag?: (tags: string | string[]) => Promise<void>;
}

/** Structural type matching optional `@vercel/functions` exports. */
export interface VercelFunctionsModuleLike {
  getCache?: (options?: { namespace?: string }) => VercelRuntimeCacheLike;
  invalidateByTag?: (tags: string | string[]) => Promise<void>;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** Configuration options for `createVercelPlatformAdapter`. */
export interface VercelPlatformAdapterOptions {
  namespace?: string;
  vercelFunctions?: VercelFunctionsModuleLike;
}

let cachedVercelFunctionsPromise: Promise<VercelFunctionsModuleLike | null> | null = null;

function loadVercelFunctions(
  injected?: VercelFunctionsModuleLike,
): Promise<VercelFunctionsModuleLike | null> {
  if (injected) {
    return Promise.resolve(injected);
  }
  if (!cachedVercelFunctionsPromise) {
    cachedVercelFunctionsPromise = (async () => {
      try {
        const modName = '@vercel/functions';
        const mod = (await import(/* @vite-ignore */ modName)) as unknown;
        if (mod && typeof mod === 'object') {
          return mod as VercelFunctionsModuleLike;
        }
        return null;
      } catch {
        return null;
      }
    })();
  }
  return cachedVercelFunctionsPromise;
}

function isServerCacheEntry(value: unknown): value is ServerCacheEntry {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.jsonPayload === 'string' &&
    typeof candidate.etag === 'string' &&
    Array.isArray(candidate.tags) &&
    typeof candidate.createdAt === 'number' &&
    typeof candidate.ttlMs === 'number'
  );
}

function extractLoaderPrefix(key: string): string | null {
  if (isFullCacheKey(key)) {
    const { loaderId } = parseCacheKey(key);
    return loaderId.length > 0 ? `${loaderId}:` : null;
  }
  const sepIdx = key.indexOf(':');
  return sepIdx > 0 ? key.slice(0, sepIdx + 1) : null;
}

function formatVercelCdnCacheControl(sMaxAgeSeconds: number, swrSeconds?: number): string {
  const base = `public, s-maxage=${Math.max(0, sMaxAgeSeconds)}`;
  if (swrSeconds !== undefined && swrSeconds > 0) {
    return `${base}, stale-while-revalidate=${swrSeconds}`;
  }
  return base;
}

/**
 * Creates a Vercel-native `PlatformAdapter` integrating `@vercel/functions` Runtime Cache,
 * `Vercel-CDN-Cache-Control` / `Vercel-Cache-Tag` headers, `invalidateByTag`, and `waitUntil`.
 */
export function createVercelPlatformAdapter(
  options?: VercelPlatformAdapterOptions,
): PlatformAdapter {
  const namespace = options?.namespace;
  const injected = options?.vercelFunctions;

  const getRuntimeCache = async (): Promise<VercelRuntimeCacheLike | null> => {
    const mod = await loadVercelFunctions(injected);
    if (!mod?.getCache) {
      return null;
    }
    return mod.getCache(namespace !== undefined ? { namespace } : undefined);
  };

  return {
    name: 'vercel',
    cacheStore: {
      async get(key: CacheKey): Promise<ServerCacheEntry | null> {
        const cache = await getRuntimeCache();
        if (!cache) {
          return null;
        }
        const raw = await cache.get(key);
        if (!isServerCacheEntry(raw)) {
          return null;
        }
        if (raw.createdAt + raw.ttlMs <= Date.now()) {
          return null;
        }
        return raw;
      },

      async set(key: CacheKey, entry: ServerCacheEntry): Promise<void> {
        const cache = await getRuntimeCache();
        if (!cache) {
          return;
        }
        const loaderPrefix = extractLoaderPrefix(key);
        const combinedTags = loaderPrefix
          ? [...entry.tags, `__rk_prefix:${loaderPrefix}`]
          : entry.tags;
        const ttl = Math.max(1, Math.ceil((entry.createdAt + entry.ttlMs - Date.now()) / 1000));
        await cache.set(key, entry, {
          ttl,
          tags: Array.from(new Set(combinedTags)),
        });
      },

      async delete(key: CacheKey): Promise<void> {
        const cache = await getRuntimeCache();
        if (!cache) {
          return;
        }
        await cache.delete(key);
      },

      async deleteByPrefix(prefix: string): Promise<void> {
        const cache = await getRuntimeCache();
        if (!cache?.expireTag) {
          return;
        }
        await cache.expireTag([`__rk_prefix:${prefix}`]);
      },

      async invalidateTags(tags: string[]): Promise<void> {
        if (tags.length === 0) {
          return;
        }
        const cache = await getRuntimeCache();
        if (!cache?.expireTag) {
          return;
        }
        await cache.expireTag(tags);
      },
    },

    formatCdnHeaders({ sMaxAgeSeconds, swrSeconds, tags }) {
      const headers: Record<string, string> = {
        'Vercel-CDN-Cache-Control': formatVercelCdnCacheControl(sMaxAgeSeconds, swrSeconds),
      };
      if (tags.length > 0) {
        headers['Vercel-Cache-Tag'] = tags.join(', ');
      }
      return headers;
    },

    async purgeCdnTags(tags: string[]): Promise<void> {
      if (tags.length === 0) {
        return;
      }
      const mod = await loadVercelFunctions(injected);
      await mod?.invalidateByTag?.(tags);
    },

    waitUntil(promise: Promise<unknown>): void {
      if (injected?.waitUntil) {
        injected.waitUntil(promise);
        return;
      }
      void loadVercelFunctions(injected).then((mod) => {
        mod?.waitUntil?.(promise);
      });
    },
  };
}
