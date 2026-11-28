import { describe, expect, it, vi } from 'vitest';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { ServerCacheEntry, ServerCacheStoreAdapter } from '../../packages/reknew/src/types';

describe('ServerMemoryCache and stampede coalescing', () => {
  it('stores and retrieves cache entries within TTL', async () => {
    const cache = createServerMemoryCache();
    const entry: ServerCacheEntry = {
      jsonPayload: JSON.stringify({ message: 'hello' }),
      etag: 'W/"hash1"',
      tags: ['greeting'],
      createdAt: Date.now(),
      ttlMs: 5000,
    };

    await cache.set('k1', entry);
    const retrieved = await cache.get('k1');

    expect(retrieved).toEqual(entry);
    expect(cache.getEntryCount()).toBe(1);
    expect(cache.getByteSize()).toBeGreaterThan(0);
  });

  it('returns null for expired entries and removes them', async () => {
    const cache = createServerMemoryCache();
    const entry: ServerCacheEntry = {
      jsonPayload: JSON.stringify({ expired: true }),
      etag: 'W/"hash2"',
      tags: [],
      createdAt: Date.now() - 1000,
      ttlMs: 500,
    };

    await cache.set('k_expired', entry);
    const retrieved = await cache.get('k_expired');

    expect(retrieved).toBeNull();
  });

  it('evicts least recently used entries when byte limit is exceeded', async () => {
    const cache = createServerMemoryCache({ maxMemoryBytes: 300 });

    const entry1: ServerCacheEntry = {
      jsonPayload: JSON.stringify({ payload: 'a'.repeat(60) }),
      etag: 'W/"e1"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60000,
    };
    const entry2: ServerCacheEntry = {
      jsonPayload: JSON.stringify({ payload: 'b'.repeat(60) }),
      etag: 'W/"e2"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60000,
    };
    const entry3: ServerCacheEntry = {
      jsonPayload: JSON.stringify({ payload: 'c'.repeat(60) }),
      etag: 'W/"e3"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60000,
    };

    await cache.set('k1', entry1);
    await cache.set('k2', entry2);

    await cache.get('k1');

    await cache.set('k3', entry3);

    expect(await cache.get('k1')).not.toBeNull();
    expect(await cache.get('k3')).not.toBeNull();
    expect(await cache.get('k2')).toBeNull();
  });

  it('invalidates entries associated with specified tags', async () => {
    const cache = createServerMemoryCache();

    await cache.set('post:1', {
      jsonPayload: JSON.stringify({ id: 1 }),
      etag: 'W/"p1"',
      tags: ['posts', 'post:1'],
      createdAt: Date.now(),
      ttlMs: 60000,
    });

    await cache.set('post:2', {
      jsonPayload: JSON.stringify({ id: 2 }),
      etag: 'W/"p2"',
      tags: ['posts', 'post:2'],
      createdAt: Date.now(),
      ttlMs: 60000,
    });

    await cache.set('user:1', {
      jsonPayload: JSON.stringify({ user: 'alice' }),
      etag: 'W/"u1"',
      tags: ['users', 'user:1'],
      createdAt: Date.now(),
      ttlMs: 60000,
    });

    await cache.invalidateTags(['post:1']);

    expect(await cache.get('post:1')).toBeNull();
    expect(await cache.get('post:2')).not.toBeNull();
    expect(await cache.get('user:1')).not.toBeNull();

    await cache.invalidateTags(['posts']);

    expect(await cache.get('post:2')).toBeNull();
    expect(await cache.get('user:1')).not.toBeNull();
  });

  it('coalesces 50 concurrent requests into a single execution via inFlightMap', async () => {
    const cache = createServerMemoryCache();
    const compute = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        jsonPayload: JSON.stringify({ generated: 123 }),
        etag: 'W/"stampede"',
        tags: ['counter'],
        createdAt: Date.now(),
        ttlMs: 60000,
      };
    });

    const requests = Array.from({ length: 50 }, () => cache.fetchOrSet('popular-key', compute));

    const results = await Promise.all(requests);

    expect(compute).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(50);
    for (const result of results) {
      expect(result.etag).toBe('W/"stampede"');
      expect(result.jsonPayload).toBe(JSON.stringify({ generated: 123 }));
    }

    const cached = await cache.get('popular-key');
    expect(cached?.etag).toBe('W/"stampede"');
  });

  it('forwards operations to external storeAdapter when configured', async () => {
    const adapterGet = vi.fn(async (_k: string) => null);
    const adapterSet = vi.fn(async (_k: string, _e: ServerCacheEntry) => {});
    const adapterDelete = vi.fn(async (_k: string) => {});
    const adapterInvalidateTags = vi.fn(async (_t: string[]) => {});

    const mockAdapter: ServerCacheStoreAdapter = {
      get: adapterGet,
      set: adapterSet,
      delete: adapterDelete,
      invalidateTags: adapterInvalidateTags,
    };

    const cache = createServerMemoryCache({ storeAdapter: mockAdapter });

    const entry: ServerCacheEntry = {
      jsonPayload: JSON.stringify({ adapter: true }),
      etag: 'W/"adapter"',
      tags: ['ext'],
      createdAt: Date.now(),
      ttlMs: 30000,
    };

    await cache.set('k_adapter', entry);
    expect(adapterSet).toHaveBeenCalledWith('k_adapter', entry);

    await cache.delete('k_adapter');
    expect(adapterDelete).toHaveBeenCalledWith('k_adapter');

    await cache.invalidateTags(['ext']);
    expect(adapterInvalidateTags).toHaveBeenCalledWith(['ext']);
  });

  it('bypasses local L1 cache by default when storeAdapter is provided to prevent stale reads across instances', async () => {
    const store = new Map<string, ServerCacheEntry>();
    const sharedAdapter: ServerCacheStoreAdapter = {
      get: async (k) => store.get(k) ?? null,
      set: async (k, e) => {
        store.set(k, e);
      },
      delete: async (k) => {
        store.delete(k);
      },
      invalidateTags: async (tags) => {
        for (const [k, v] of store.entries()) {
          if (v.tags.some((t) => tags.includes(t))) {
            store.delete(k);
          }
        }
      },
    };

    const instanceA = createServerMemoryCache({ storeAdapter: sharedAdapter });
    const instanceB = createServerMemoryCache({ storeAdapter: sharedAdapter });

    await instanceA.set('shared:post:1', {
      jsonPayload: JSON.stringify({ title: 'Initial' }),
      etag: 'W/"v1"',
      tags: ['post:1'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    expect((await instanceB.get('shared:post:1'))?.etag).toBe('W/"v1"');
    expect(instanceA.getEntryCount()).toBe(0);
    expect(instanceB.getEntryCount()).toBe(0);

    await instanceA.invalidateTags(['post:1']);

    expect(await instanceB.get('shared:post:1')).toBeNull();
  });

  it('allows opting into local L1 cache with enableLocalCache: true alongside storeAdapter', async () => {
    const store = new Map<string, ServerCacheEntry>();
    const adapterGet = vi.fn(async (k: string) => store.get(k) ?? null);
    const sharedAdapter: ServerCacheStoreAdapter = {
      get: adapterGet,
      set: async (k, e) => {
        store.set(k, e);
      },
      delete: async (k) => {
        store.delete(k);
      },
      invalidateTags: async () => {},
    };

    const cache = createServerMemoryCache({
      storeAdapter: sharedAdapter,
      enableLocalCache: true,
    });

    await cache.set('opt-in:1', {
      jsonPayload: JSON.stringify({ ok: true }),
      etag: 'W/"opt"',
      tags: ['opt'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    expect(cache.getEntryCount()).toBe(1);
    const hit = await cache.get('opt-in:1');
    expect(hit?.etag).toBe('W/"opt"');
    expect(adapterGet).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent fetchOrSet calls through inFlightMap before calling storeAdapter.get and guards clear() races', async () => {
    const store = new Map<string, ServerCacheEntry>();
    let resolveAdapterGet: ((value: ServerCacheEntry | null) => void) | undefined;
    const adapterGet = vi.fn(
      () =>
        new Promise<ServerCacheEntry | null>((resolve) => {
          resolveAdapterGet = resolve;
        }),
    );
    const sharedAdapter: ServerCacheStoreAdapter = {
      get: adapterGet,
      set: async (k, e) => {
        store.set(k, e);
      },
      delete: async (k) => {
        store.delete(k);
      },
      invalidateTags: async () => {},
    };

    const cache = createServerMemoryCache({ storeAdapter: sharedAdapter });
    const compute = vi.fn(async () => ({
      jsonPayload: JSON.stringify({ n: 1 }),
      etag: 'W/"n1"',
      tags: ['t1'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    }));

    const calls = Array.from({ length: 20 }, () => cache.fetchOrSet('stampede:key', compute));
    expect(adapterGet).toHaveBeenCalledTimes(1);

    resolveAdapterGet?.(null);
    const results = await Promise.all(calls);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.etag === 'W/"n1"')).toBe(true);

    let resolveSlowCompute: ((value: ServerCacheEntry) => void) | undefined;
    let markSlowEntered: (() => void) | undefined;
    const slowEntered = new Promise<void>((resolve) => {
      markSlowEntered = resolve;
    });
    const slowCompute = vi.fn(
      () =>
        new Promise<ServerCacheEntry>((resolve) => {
          resolveSlowCompute = resolve;
          markSlowEntered?.();
        }),
    );
    const instantAdapter: ServerCacheStoreAdapter = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      invalidateTags: async () => {},
    };
    const raceCache = createServerMemoryCache({ storeAdapter: instantAdapter });
    const oldPromise = raceCache.fetchOrSet('race:key', slowCompute);
    await slowEntered;
    await raceCache.clear();

    const newCompute = vi.fn(
      () =>
        new Promise<ServerCacheEntry>((resolve) => {
          setTimeout(() => {
            resolve({
              jsonPayload: JSON.stringify({ v: 'new' }),
              etag: 'W/"new"',
              tags: [],
              createdAt: Date.now(),
              ttlMs: 60_000,
            });
          }, 20);
        }),
    );

    const newPromiseA = raceCache.fetchOrSet('race:key', newCompute);
    resolveSlowCompute?.({
      jsonPayload: JSON.stringify({ v: 'old' }),
      etag: 'W/"old"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await oldPromise;

    const newPromiseB = raceCache.fetchOrSet('race:key', newCompute);
    const [newA, newB] = await Promise.all([newPromiseA, newPromiseB]);
    expect(newA.etag).toBe('W/"new"');
    expect(newB.etag).toBe('W/"new"');
    expect(newCompute).toHaveBeenCalledTimes(1);
  });

  it('guards in-flight fetchOrSet against delete and invalidateTags races and rejects invalid/oversized entries', async () => {
    const cache = createServerMemoryCache({ maxMemoryBytes: 120 });

    let resolveStale: ((entry: ServerCacheEntry) => void) | undefined;
    const stalePromise = cache.fetchOrSet(
      'race:delete',
      () =>
        new Promise<ServerCacheEntry>((resolve) => {
          resolveStale = resolve;
        }),
    );

    await cache.delete('race:delete');
    resolveStale?.({
      jsonPayload: JSON.stringify({ v: 'stale' }),
      etag: 'W/"stale"',
      tags: ['tag:a'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await stalePromise;
    expect(await cache.get('race:delete')).toBeNull();

    let resolveTagStale: ((entry: ServerCacheEntry) => void) | undefined;
    const tagPromise = cache.fetchOrSet(
      'race:tag',
      () =>
        new Promise<ServerCacheEntry>((resolve) => {
          resolveTagStale = resolve;
        }),
    );

    await cache.invalidateTags(['tag:b']);
    resolveTagStale?.({
      jsonPayload: JSON.stringify({ v: 'tag-stale' }),
      etag: 'W/"tag-stale"',
      tags: ['tag:b'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await tagPromise;
    expect(await cache.get('race:tag')).toBeNull();

    await cache.set('valid:small', {
      jsonPayload: '{"ok":true}',
      etag: 'W/"1"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    await cache.set('invalid:ttl', {
      jsonPayload: '{"ok":false}',
      etag: 'W/"2"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 0,
    });
    await cache.set('oversized:entry', {
      jsonPayload: JSON.stringify({ data: 'x'.repeat(300) }),
      etag: 'W/"big"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    expect(await cache.get('invalid:ttl')).toBeNull();
    expect(await cache.get('oversized:entry')).toBeNull();
    expect(await cache.get('valid:small')).not.toBeNull();
  });

  it('bounds sequence tracking maps across 5500 deletes and tag invalidations and resets on clear', async () => {
    const cache = createServerMemoryCache();
    for (let i = 0; i < 5500; i += 1) {
      await cache.delete(`bounded:key:${i}`);
      await cache.invalidateTags([`bounded:tag:${i}`]);
    }
    await cache.clear();
    const result = await cache.fetchOrSet('bounded:after-clear', async () => ({
      jsonPayload: '{"ok":true}',
      etag: 'W/"ok"',
      tags: ['bounded:tag:0'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    }));
    expect(result.etag).toBe('W/"ok"');
    expect(await cache.get('bounded:after-clear')).not.toBeNull();
  });

  it('does not falsely mark unrelated fetchOrSet stale after 5005 deletes, guards storeAdapter TTL on set, and supports deleteByPrefix', async () => {
    const cache = createServerMemoryCache();
    for (let i = 0; i < 5005; i += 1) {
      await cache.delete(`old:key:${i}`);
    }

    let resolveSlow!: (entry: {
      jsonPayload: string;
      etag: string;
      tags: string[];
      createdAt: number;
      ttlMs: number;
    }) => void;
    const slowPromise = cache.fetchOrSet(
      'target:key',
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    );

    await cache.delete('unrelated:key');
    resolveSlow({
      jsonPayload: '{"data":"ok"}',
      etag: 'W/"target"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    const res = await slowPromise;
    expect(res.etag).toBe('W/"target"');
    expect(await cache.get('target:key')).not.toBeNull();

    const adapterSetSpy = vi.fn(async () => {});
    const adapterDeleteSpy = vi.fn(async () => {});
    const adapterDeleteByPrefixSpy = vi.fn(async () => {});
    const adapterCache = createServerMemoryCache({
      enableLocalCache: true,
      storeAdapter: {
        get: async () => null,
        set: adapterSetSpy,
        delete: adapterDeleteSpy,
        deleteByPrefix: adapterDeleteByPrefixSpy,
        invalidateTags: async () => {},
      },
    });

    await adapterCache.set('expired:ttl', {
      jsonPayload: '{"ok":false}',
      etag: 'W/"exp"',
      tags: [],
      createdAt: Date.now() - 10_000,
      ttlMs: 1_000,
    });
    await adapterCache.set('zero:ttl', {
      jsonPayload: '{"ok":false}',
      etag: 'W/"zero"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 0,
    });
    expect(adapterSetSpy).not.toHaveBeenCalled();
    expect(adapterDeleteSpy).toHaveBeenCalledWith('expired:ttl');
    expect(adapterDeleteSpy).toHaveBeenCalledWith('zero:ttl');

    await adapterCache.set('postLoader:{"id":"1"}', {
      jsonPayload: '{"id":"1"}',
      etag: 'W/"p1"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await adapterCache.set('postLoader:{"id":"2"}', {
      jsonPayload: '{"id":"2"}',
      etag: 'W/"p2"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await adapterCache.set('userLoader:{}', {
      jsonPayload: '{"user":"a"}',
      etag: 'W/"u1"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    await adapterCache.deleteByPrefix('postLoader:');
    expect(await adapterCache.get('postLoader:{"id":"1"}')).toBeNull();
    expect(await adapterCache.get('postLoader:{"id":"2"}')).toBeNull();
    expect(await adapterCache.get('userLoader:{}')).not.toBeNull();
    expect(adapterDeleteByPrefixSpy).toHaveBeenCalledWith('postLoader:');
  });

  it('prevents stale in-flight fetchOrSet writes when deleteByPrefix runs before compute resolves', async () => {
    const cache = createServerMemoryCache();
    let resolveSlowCompute: ((value: ServerCacheEntry) => void) | undefined;
    let markSlowEntered: (() => void) | undefined;
    const slowEntered = new Promise<void>((resolve) => {
      markSlowEntered = resolve;
    });

    const slowCompute = vi.fn(
      () =>
        new Promise<ServerCacheEntry>((resolve) => {
          resolveSlowCompute = resolve;
          markSlowEntered?.();
        }),
    );

    const pendingFetch = cache.fetchOrSet('prefixRace:{"id":"1"}', slowCompute);
    await slowEntered;

    await cache.deleteByPrefix('prefixRace:');

    resolveSlowCompute?.({
      jsonPayload: JSON.stringify({ stale: true }),
      etag: 'W/"stale"',
      tags: ['prefix-race'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await pendingFetch;

    expect(await cache.get('prefixRace:{"id":"1"}')).toBeNull();
  });

  it('discards stale storeAdapter.get result when deleteByPrefix runs while get is in flight', async () => {
    let resolveStoreGet: ((entry: ServerCacheEntry | null) => void) | undefined;
    let enteredGet!: () => void;
    const getEntered = new Promise<void>((resolve) => {
      enteredGet = resolve;
    });

    const adapter: ServerCacheStoreAdapter = {
      async get() {
        enteredGet();
        return new Promise<ServerCacheEntry | null>((resolve) => {
          resolveStoreGet = resolve;
        });
      },
      async set() {},
      async delete() {},
      async invalidateTags() {},
      async deleteByPrefix() {},
      async clear() {},
    };

    const cache = createServerMemoryCache({
      storeAdapter: adapter,
      enableLocalCache: false,
    });

    const pendingGet = cache.get('post:1');
    await getEntered;

    await cache.deleteByPrefix('post:');

    resolveStoreGet?.({
      jsonPayload: JSON.stringify({ stale: true }),
      etag: 'W/"stale"',
      tags: ['post'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    expect(await pendingGet).toBeNull();
  });
});
