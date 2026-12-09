import { describe, expect, it, vi } from 'vitest';
import {
  createKvCacheAdapter,
  createServerMemoryCache,
} from '../../packages/reknew/src/server/index';
import type { KvCacheBackend, ServerCacheEntry } from '../../packages/reknew/src/types';

function createMockKvBackend(withMget = false): {
  backend: KvCacheBackend;
  mgetSpy: ReturnType<typeof vi.fn>;
} {
  const store = new Map<string, string>();
  const mgetSpy = vi.fn(async (keys: string[]) => keys.map((key) => store.get(key) ?? null));

  const backend: KvCacheBackend = {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
    },
    del: async (key: string) => {
      store.delete(key);
    },
    incr: async (key: string) => {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    },
    ...(withMget ? { mget: mgetSpy } : {}),
  };

  return { backend, mgetSpy };
}

function makeEntry(tags: string[], payload = '{"ok":true}'): ServerCacheEntry {
  return {
    jsonPayload: payload,
    etag: 'W/"test"',
    tags,
    createdAt: Date.now(),
    ttlMs: 60_000,
  };
}

describe('createKvCacheAdapter', () => {
  it('shares cached entries between isolated memory cache instances', async () => {
    const { backend } = createMockKvBackend();
    const cacheA = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });
    const cacheB = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });

    const entry = makeEntry(['articles'], '{"id":1}');
    await cacheA.set('articlesLoader:{"id":1}', entry);

    const hit = await cacheB.get('articlesLoader:{"id":1}');
    expect(hit).toEqual(entry);
  });

  it('invalidates tagged entries across instances in O(1) while preserving unrelated tags', async () => {
    const { backend } = createMockKvBackend();
    const cacheA = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });
    const cacheB = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });

    await cacheA.set('articlesLoader:{"page":1}', makeEntry(['articles', 'list'], '{"p":1}'));
    await cacheA.set('authorsLoader:{"id":2}', makeEntry(['authors'], '{"a":2}'));

    await cacheA.invalidateTags(['articles']);

    expect(await cacheB.get('articlesLoader:{"page":1}')).toBeNull();
    expect(await cacheB.get('authorsLoader:{"id":2}')).toEqual(
      expect.objectContaining({ jsonPayload: '{"a":2}' }),
    );
  });

  it('invalidates entries matching deleteByPrefix across instances while preserving other loaders', async () => {
    const { backend } = createMockKvBackend();
    const cacheA = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });
    const cacheB = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });

    await cacheA.set('articlesLoader:{"page":1}', makeEntry([], '{"p":1}'));
    await cacheA.set('otherLoader:{}', makeEntry([], '{"o":1}'));

    await cacheA.deleteByPrefix('articlesLoader:');

    expect(await cacheB.get('articlesLoader:{"page":1}')).toBeNull();
    expect(await cacheB.get('otherLoader:{}')).toEqual(
      expect.objectContaining({ jsonPayload: '{"o":1}' }),
    );
  });

  it('batches multi-tag version verification into a single mget call when backend.mget is provided', async () => {
    const { backend, mgetSpy } = createMockKvBackend(true);
    const cacheA = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });
    const cacheB = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });

    await cacheA.set('multiTagLoader:{}', makeEntry(['t1', 't2', 't3'], '{"multi":true}'));
    mgetSpy.mockClear();

    const hit = await cacheB.get('multiTagLoader:{}');
    expect(hit).toEqual(expect.objectContaining({ jsonPayload: '{"multi":true}' }));
    expect(mgetSpy).toHaveBeenCalledTimes(1);
    expect(mgetSpy.mock.calls[0]?.[0]).toHaveLength(4);
  });

  it('invalidates colon-containing loaderId entries via deleteByPrefix', async () => {
    const { backend } = createMockKvBackend();
    const cache = createServerMemoryCache({ storeAdapter: createKvCacheAdapter(backend) });

    await cache.set('ns:posts:{"id":"1"}', makeEntry([], '{"id":"1"}'));
    await cache.set('ns:other:{"id":"2"}', makeEntry([], '{"id":"2"}'));

    await cache.deleteByPrefix('ns:posts:');

    expect(await cache.get('ns:posts:{"id":"1"}')).toBeNull();
    expect(await cache.get('ns:other:{"id":"2"}')).toEqual(
      expect.objectContaining({ jsonPayload: '{"id":"2"}' }),
    );
  });
});
