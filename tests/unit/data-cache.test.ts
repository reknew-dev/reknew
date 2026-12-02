import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import {
  isReloadRequired,
  setReloadRequired,
} from '../../packages/reknew/src/runtime/react/router';
import type { CacheTag, LoaderClientProxy } from '../../packages/reknew/src/types';

describe('DataCache core store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const dummyLoader: LoaderClientProxy<{ id: string }, { id: string; name: string }> = {
    id: 'dummyLoader',
    options: {
      scope: 'public',
      staleTime: 30_000,
      gcTime: 300_000,
      revalidateOnFocus: true,
    },
    read: () => ({ id: '1', name: 'dummy' }),
  };

  it('generates memoized cache keys avoiding re-serialization for same args reference', () => {
    const cache = createDataCache();
    const args = { id: 'p1' };
    const key1 = cache.getMemoizedKey('loader1', args);
    const key2 = cache.getMemoizedKey('loader1', args);
    expect(key1).toBe('loader1:{"id":"p1"}');
    expect(key1).toBe(key2);
  });

  it('returns default initial pending snapshot with revision 0 and referential stability for unknown keys', () => {
    const cache = createDataCache();
    const snapshot1 = cache.getSnapshot('unknown:key');
    const snapshot2 = cache.getSnapshot('unknown:key');
    expect(snapshot1).toBe(snapshot2);
    expect(snapshot1).toEqual({
      status: 'pending',
      data: undefined,
      error: undefined,
      revision: 0,
    });

    const rollback = cache.applyOptimistic<{ v: number }>('unknown:overlay', () => ({ v: 1 }));
    const ovSnap1 = cache.getSnapshot('unknown:overlay');
    const ovSnap2 = cache.getSnapshot('unknown:overlay');
    expect(ovSnap1).toBe(ovSnap2);
    rollback();
    expect(cache.getSnapshot('unknown:overlay')).toBe(snapshot1);
  });

  it('creates new snapshot reference with incremented revision upon state updates', () => {
    const cache = createDataCache();
    const key = 'post:{"id":"1"}';
    const snap0 = cache.getSnapshot(key);

    cache.setEntryData(key, { title: 'First' });
    const snap1 = cache.getSnapshot<{ title: string }>(key);

    expect(snap1).not.toBe(snap0);
    expect(snap1.status).toBe('resolved');
    expect(snap1.data).toEqual({ title: 'First' });
    expect(snap1.revision).toBe(1);

    cache.setEntryData(key, { title: 'Second' });
    const snap2 = cache.getSnapshot<{ title: string }>(key);

    expect(snap2).not.toBe(snap1);
    expect(snap2.data).toEqual({ title: 'Second' });
    expect(snap2.revision).toBe(2);
  });

  it('notifies subscribers when snapshot changes', () => {
    const cache = createDataCache();
    const key = 'post:{"id":"1"}';
    const listener = vi.fn();

    const unsubscribe = cache.subscribeKey(key, listener);
    cache.setEntryData(key, { count: 1 });
    expect(listener).toHaveBeenCalledTimes(1);

    cache.setEntryData(key, { count: 2 });
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    cache.setEntryData(key, { count: 3 });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('calculates monotonic staleAt and extends TTL on touch / 304 Not Modified', () => {
    const cache = createDataCache();
    const key = cache.getMemoizedKey(dummyLoader.id, { id: '1' });

    cache.setEntryData(
      key,
      { id: '1', name: 'Alice' },
      {
        etag: 'W/"v1"',
        serverRemainingTtlMs: 20_000,
        scope: 'public',
      },
    );

    const entry = cache.getEntry(dummyLoader, { id: '1' });
    expect(entry).toBeDefined();
    const initialStaleAt = entry?.staleAt ?? 0;
    expect(initialStaleAt).toBeGreaterThan(0);

    vi.advanceTimersByTime(5000);
    cache.touchEntry(key, 20_000);

    const touchedEntry = cache.getEntry(dummyLoader, { id: '1' });
    expect(touchedEntry?.staleAt).toBeGreaterThan(initialStaleAt);
  });

  it('handles optimistic overlays with in-flight GET competition safety and rollback', () => {
    const cache = createDataCache();
    const key = 'counter:{}';
    cache.setEntryData(key, { count: 10 });

    const rollback = cache.applyOptimistic<{ count: number }>(key, (prev) => ({
      count: (prev?.count ?? 0) + 1,
    }));

    let snap = cache.getSnapshot<{ count: number }>(key);
    expect(snap.data?.count).toBe(11);

    cache.setEntryData(key, { count: 10 });
    snap = cache.getSnapshot<{ count: number }>(key);
    expect(snap.data?.count).toBe(11);

    rollback();
    snap = cache.getSnapshot<{ count: number }>(key);
    expect(snap.data?.count).toBe(10);
  });

  it('applies action success by updating baseData and clearing overlays in a single transaction', () => {
    const cache = createDataCache();
    const key = 'counter:{}';
    cache.setEntryData(key, { count: 10 });

    cache.applyOptimistic<{ count: number }>(key, (prev) => ({
      count: (prev?.count ?? 0) + 1,
    }));

    cache.applyActionSuccess(
      {
        [key]: { data: { count: 20 }, etag: 'W/"v2"' },
      },
      ['counter'],
    );

    const snap = cache.getSnapshot<{ count: number }>(key);
    expect(snap.data?.count).toBe(20);
  });

  it('preserves active subscribers via Active Pinning and evicts beyond 50 inactive entries via LRU', () => {
    const cache = createDataCache({ maxInactiveEntries: 50 });

    const activeKey = 'active:key';
    cache.setEntryData(activeKey, { active: true });
    cache.subscribeKey(activeKey, () => {});

    for (let i = 0; i < 60; i++) {
      cache.setEntryData(`inactive:${i}`, { i });
    }

    expect(cache.getSnapshot(activeKey).status).toBe('resolved');
    expect(cache.getSnapshot('inactive:0').status).toBe('pending');
    expect(cache.getSnapshot('inactive:59').status).toBe('resolved');
  });

  it('purges inactive entries after gcTime timer expires', () => {
    const cache = createDataCache({ defaultGcTimeMs: 10_000 });
    const key = 'temp:key';

    const unsub = cache.subscribeKey(key, () => {});
    cache.setEntryData(key, { temp: true });
    expect(cache.getSnapshot(key).status).toBe('resolved');

    unsub();
    vi.advanceTimersByTime(11_000);

    expect(cache.getSnapshot(key).status).toBe('pending');
  });

  it('purges all private cache entries when userScope changes via clearPrivateCache or setUserScope', () => {
    const cache = createDataCache({ userScope: 'user_1' });

    cache.setEntryData('pub:1', { pub: true }, { scope: 'public' });
    cache.setEntryData('priv:1', { priv: true }, { scope: 'private' });

    expect(cache.getSnapshot('pub:1').status).toBe('resolved');
    expect(cache.getSnapshot('priv:1').status).toBe('resolved');

    cache.setUserScope('user_2');

    expect(cache.getSnapshot('pub:1').status).toBe('resolved');
    expect(cache.getSnapshot('priv:1').status).toBe('pending');
    expect(cache.getUserScope()).toBe('user_2');
  });

  it('bumps snapshot revision and resets staleAt for active entries matching invalidatedTags in applyActionSuccess', () => {
    const cache = createDataCache();
    const key = 'extraActive:{}';
    cache.setEntryData(key, { v: 1 }, { tags: ['tag:extra'], staleTime: 60_000 });
    cache.subscribeKey(key, () => {});

    const beforeSnap = cache.getSnapshot(key);
    cache.applyActionSuccess({}, ['tag:extra']);
    const afterSnap = cache.getSnapshot(key);

    expect(afterSnap).not.toBe(beforeSnap);
    expect(afterSnap.revision).toBe(beforeSnap.revision + 1);
  });

  it('marks matching entries stale and revalidates on invalidate', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      data: { id: '1', name: 'Bob' },
      status: 200,
    });
    const cache = createDataCache({ fetcher });
    const key = cache.getMemoizedKey(dummyLoader.id, { id: '1' });

    cache.setEntryData(key, { id: '1', name: 'Alice' }, { tags: ['article:1'] });
    cache.subscribeKey(key, () => {});

    await cache.invalidate('article:1' as CacheTag);

    expect(fetcher).toHaveBeenCalled();
  });

  it('ignores updater returning undefined in setData without wiping or corrupting existing entry', () => {
    const cache = createDataCache();
    cache.setData(dummyLoader, { id: '1' }, (prev) => (prev ? { ...prev, name: 'Updated' } : prev));
    expect(cache.getData(dummyLoader, { id: '1' })).toBeUndefined();

    cache.setData(dummyLoader, { id: '1' }, { id: '1', name: 'Initial' });
    expect(cache.getData(dummyLoader, { id: '1' })).toEqual({ id: '1', name: 'Initial' });

    cache.setData(dummyLoader, { id: '1' }, (prev) => (prev ? { ...prev, name: 'Updated' } : prev));
    expect(cache.getData(dummyLoader, { id: '1' })).toEqual({ id: '1', name: 'Updated' });
  });

  it('retains inactive entries with SWR (staleAt = 0) instead of deleting them when tags match in applyActionSuccess', () => {
    const cache = createDataCache();
    const key = cache.getMemoizedKey(dummyLoader.id, { id: '1' });
    cache.setEntryData(
      key,
      { id: '1', name: 'Preserved SWR' },
      { tags: ['posts-list'], staleTime: 60_000 },
    );

    const beforeSnapshot = cache.getSnapshot(key);
    expect(beforeSnapshot.status).toBe('resolved');

    cache.applyActionSuccess({}, ['posts-list']);

    const afterData = cache.getData(dummyLoader, { id: '1' });
    const afterSnapshot = cache.getSnapshot(key);

    expect(afterData).toEqual({ id: '1', name: 'Preserved SWR' });
    expect(afterSnapshot.status).toBe('resolved');
    expect(afterSnapshot.data).toEqual({ id: '1', name: 'Preserved SWR' });
  });

  it('parses args from cache key and preserves staleTime, gcTime, and tags when invalidating by tag', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      data: { id: '42', name: 'Refreshed Article' },
      etag: 'W/"v2"',
      status: 200,
    });
    const cache = createDataCache({ fetcher });
    const key = cache.getMemoizedKey(dummyLoader.id, { id: '42' });

    cache.setEntryData(
      key,
      { id: '42', name: 'Initial Article' },
      {
        etag: 'W/"v1"',
        tags: ['article:42'],
        scope: 'public',
        staleTime: 45_000,
        gcTime: 180_000,
      },
    );
    cache.subscribeKey(key, () => {});

    await cache.invalidate('article:42' as CacheTag);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      dummyLoader.id,
      { id: '42' },
      expect.objectContaining({
        etag: 'W/"v1"',
        scope: 'public',
      }),
    );

    const updated = cache.getEntry(dummyLoader, { id: '42' });
    expect(updated?.baseData).toEqual({ id: '42', name: 'Refreshed Article' });
    expect(updated?.staleTimeMs).toBe(45_000);
    expect(updated?.gcTimeMs).toBe(180_000);
    expect(updated?.tags).toEqual(['article:42']);
    expect((updated?.staleAt ?? 0) - performance.now()).toBeGreaterThan(40_000);
  });

  it('preserves staleTime, gcTime, and tags when invalidating by loader and args', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      data: { id: '7', name: 'Refreshed By Loader' },
      etag: 'W/"v3"',
      status: 200,
    });
    const cache = createDataCache({ fetcher });
    const key = cache.getMemoizedKey(dummyLoader.id, { id: '7' });

    cache.setEntryData(
      key,
      { id: '7', name: 'Old By Loader' },
      {
        etag: 'W/"v1"',
        tags: ['article:7'],
        scope: 'public',
        staleTime: 30_000,
        gcTime: 120_000,
      },
    );
    cache.subscribeKey(key, () => {});

    await cache.invalidate(dummyLoader, { id: '7' });

    const updated = cache.getEntry(dummyLoader, { id: '7' });
    expect(updated?.baseData).toEqual({ id: '7', name: 'Refreshed By Loader' });
    expect(updated?.staleTimeMs).toBe(30_000);
    expect(updated?.gcTimeMs).toBe(120_000);
    expect(updated?.tags).toEqual(['article:7']);
  });

  it('refetches active invalidated entries via default effectiveFetcher when no custom fetcher option is provided', async () => {
    vi.useRealTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: { id: '9', name: 'Fetched Via Default Fetcher' },
          etag: 'W/"v9"',
          tags: ['article:9'],
          serverStaleTime: 120_000,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const cache = createDataCache();
    const key = cache.getMemoizedKey(dummyLoader.id, { id: '9' });

    cache.setEntryData(
      key,
      { id: '9', name: 'Old Default Fetcher' },
      {
        etag: 'W/"v1"',
        tags: ['article:9'],
        scope: 'public',
        staleTime: 60_000,
        gcTime: 240_000,
      },
    );
    cache.subscribeKey(key, () => {});

    cache.applyActionSuccess({}, ['article:9']);

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    await vi.waitFor(() => {
      expect(cache.getData(dummyLoader, { id: '9' })).toEqual({
        id: '9',
        name: 'Fetched Via Default Fetcher',
      });
    });

    const refreshed = cache.getEntry(dummyLoader, { id: '9' });
    expect(refreshed?.staleTimeMs).toBe(60_000);
    expect(refreshed?.gcTimeMs).toBe(240_000);
    expect(refreshed?.etag).toBe('W/"v9"');

    fetchSpy.mockRestore();
  });

  it('preserves scope and staleTime metadata on newly populated entries from applyActionSuccess updatedLoaders', () => {
    const cache = createDataCache({ userScope: 'user_a' });
    const cartKey = 'cartLoader:{}';

    cache.applyActionSuccess(
      {
        [cartKey]: {
          data: [{ productId: 'p1', quantity: 2 }],
          etag: 'W/"cart-v2"',
          tags: ['user-cart'],
          scope: 'private',
          staleTime: 5_000,
        },
      },
      ['user-cart'],
    );

    const cartLoaderProxy: LoaderClientProxy<Record<string, never>, unknown> = {
      id: 'cartLoader',
      options: { scope: 'private', staleTime: 5_000, gcTime: 300_000, revalidateOnFocus: true },
      read: () => [],
    };
    const entry = cache.getEntry(cartLoaderProxy, {});
    expect(entry?.scope).toBe('private');
    expect(entry?.staleTimeMs).toBe(5_000);
    expect((entry?.staleAt ?? 0) - performance.now()).toBeGreaterThan(4_000);

    cache.setUserScope('guest');
    expect(cache.getSnapshot(cartKey).status).toBe('pending');
  });

  it('retains post-hydration staleTime: 0 skip across repeated mount checks until clearInitialRevalidateSkips or invalidate', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      status: 304,
      serverRemainingTtlMs: 300_000,
    });
    const cache = createDataCache({ fetcher });
    const zeroStaleLoader: LoaderClientProxy<Record<string, never>, { title: string }> = {
      id: 'zeroStalePublicLoader',
      options: {
        scope: 'public',
        staleTime: 0,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
      read: () => ({ title: 'Home' }),
    };
    const key = cache.getMemoizedKey(zeroStaleLoader.id, {});

    cache.setEntryData(
      key,
      { title: 'SSR Home' },
      {
        etag: 'W/"ssr-v1"',
        tags: ['home:tag'],
        scope: 'public',
        staleTime: 0,
        serverRemainingTtlMs: 300_000,
        hydrated: true,
      },
    );

    const entry = cache.getEntry(zeroStaleLoader, {});
    expect(entry?.staleTimeMs).toBe(0);
    expect(entry?.staleAt ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(performance.now());

    cache.checkAndRevalidateIfStale(zeroStaleLoader, {}, key);
    cache.checkAndRevalidateIfStale(zeroStaleLoader, {}, key);
    cache.checkAndRevalidateIfStale(zeroStaleLoader, {}, key);
    expect(fetcher).toHaveBeenCalledTimes(0);

    cache.clearInitialRevalidateSkips();
    cache.checkAndRevalidateIfStale(zeroStaleLoader, {}, key);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      zeroStaleLoader.id,
      {},
      expect.objectContaining({
        etag: 'W/"ssr-v1"',
        scope: 'public',
      }),
    );

    await Promise.resolve();
    const afterTouch = cache.getEntry(zeroStaleLoader, {});
    expect((afterTouch?.staleAt ?? 0) - performance.now()).toBeLessThanOrEqual(0);

    const invCache = createDataCache({ fetcher });
    fetcher.mockClear();
    const invKey = invCache.getMemoizedKey(zeroStaleLoader.id, {});
    invCache.setEntryData(
      invKey,
      { title: 'SSR Hydrated' },
      {
        etag: 'W/"ssr-v2"',
        tags: ['home:tag'],
        scope: 'public',
        staleTime: 0,
        hydrated: true,
      },
    );
    const unsub = invCache.subscribeKey(invKey, () => {});
    await invCache.invalidate(zeroStaleLoader, {});
    expect(fetcher).toHaveBeenCalledTimes(1);
    invCache.checkAndRevalidateIfStale(zeroStaleLoader, {}, invKey);
    expect(fetcher).toHaveBeenCalledTimes(2);
    unsub();
  });

  it('returns prioritized deduplicated action target keys (overlays, then subscribers, then cached entries)', () => {
    const cache = createDataCache();
    cache.setEntryData('cachedOnly:{}', { ok: true });
    cache.setEntryData('subscribedKey:{"id":"1"}', { ok: true });
    cache.setEntryData('overlayKey:{}', { count: 1 });

    cache.subscribeKey('subscribedKey:{"id":"1"}', () => {});
    cache.applyOptimistic<{ count: number }>('overlayKey:{}', (prev) => ({
      count: (prev?.count ?? 0) + 1,
    }));
    cache.applyOptimistic<{ v: number }>('unmountedOverlay:{}', () => ({ v: 1 }));

    const keys = cache.getActionTargetKeys?.() ?? [];
    expect(keys).toEqual([
      'overlayKey:{}',
      'unmountedOverlay:{}',
      'subscribedKey:{"id":"1"}',
      'cachedOnly:{}',
    ]);
  });

  it('computes serverRemainingTtlMs from Cache-Control s-maxage and Age headers on 200 and 304 public loader responses', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { id: 'age1', name: 'Aged 200' },
            etag: 'W/"age-v1"',
            tags: ['article:age1'],
            serverStaleTime: 300_000,
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=0, s-maxage=300',
              Age: '290',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 304,
          headers: {
            ETag: 'W/"age-v1"',
            'Cache-Control': 'public, max-age=0, s-maxage=300',
            Age: '295',
          },
        }),
      );

    const cache = createDataCache();
    const ageLoader: LoaderClientProxy<{ id: string }, { id: string; name: string }> = {
      id: 'ageLoader',
      options: {
        scope: 'public',
        staleTime: 60_000,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
      read: () => ({ id: 'age1', name: 'Aged' }),
    };

    await cache.fetch(ageLoader, { id: 'age1' });
    const entryAfter200 = cache.getEntry(ageLoader, { id: 'age1' });
    expect((entryAfter200?.staleAt ?? 0) - performance.now()).toBeLessThanOrEqual(10_500);
    expect((entryAfter200?.staleAt ?? 0) - performance.now()).toBeGreaterThanOrEqual(9_000);

    vi.advanceTimersByTime(15_000);
    await cache.fetch(ageLoader, { id: 'age1' });
    const entryAfter304 = cache.getEntry(ageLoader, { id: 'age1' });
    expect((entryAfter304?.staleAt ?? 0) - performance.now()).toBeLessThanOrEqual(5_500);
    expect((entryAfter304?.staleAt ?? 0) - performance.now()).toBeGreaterThanOrEqual(4_500);

    fetchSpy.mockRestore();
  });

  it('updates userScope and purges private entries when private-batch returns a different userScope', async () => {
    vi.useRealTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          userScope: 'hmac_u2',
          notModified: [],
          updated: {
            'profileLoader:{}': {
              data: { name: 'User 2' },
              etag: 'W/"u2"',
              tags: ['user-profile'],
            },
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const cache = createDataCache({ userScope: 'hmac_u1' });
    cache.setEntryData('oldCartLoader:{}', { items: ['p1'] }, { scope: 'private' });
    cache.setEntryData('pubCatalogLoader:{}', { items: ['c1'] }, { scope: 'public' });

    const profileLoader: LoaderClientProxy<Record<string, never>, { name: string }> = {
      id: 'profileLoader',
      options: { scope: 'private', staleTime: 5_000, gcTime: 300_000, revalidateOnFocus: true },
      read: () => ({ name: 'Guest' }),
    };

    await cache.fetch(profileLoader, {});

    expect(cache.getUserScope()).toBe('hmac_u2');
    expect(cache.getSnapshot('oldCartLoader:{}').status).toBe('pending');
    expect(cache.getSnapshot('pubCatalogLoader:{}').status).toBe('resolved');
    expect(cache.getData(profileLoader, {})).toEqual({ name: 'User 2' });

    fetchSpy.mockRestore();
  });

  it('sends buildId query/header and flags reloadRequired when X-Reload-Required: true is returned on public or batch fetches', async () => {
    vi.useRealTimers();
    setReloadRequired(false);
    (window as { __REKNEW_BUILD_ID__?: string }).__REKNEW_BUILD_ID__ = 'build_42';

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { id: '1', name: 'New Build Public' },
            etag: 'W/"b43"',
            tags: [],
            serverStaleTime: 60_000,
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Reload-Required': 'true',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            userScope: 'guest',
            notModified: [],
            updated: {
              'privSkewLoader:{}': {
                data: { ok: true },
                etag: 'W/"p43"',
                tags: [],
              },
            },
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'X-Reload-Required': 'true',
            },
          },
        ),
      );

    const cache = createDataCache();
    await cache.fetch(dummyLoader, { id: '1' });

    expect(fetchSpy.mock.calls[0]?.[0]).toContain('v=build_42');
    expect(isReloadRequired()).toBe(true);

    setReloadRequired(false);
    const privSkewLoader: LoaderClientProxy<Record<string, never>, { ok: boolean }> = {
      id: 'privSkewLoader',
      options: { scope: 'private', staleTime: 0, gcTime: 300_000, revalidateOnFocus: true },
      read: () => ({ ok: false }),
    };
    await cache.fetch(privSkewLoader, {});

    const batchHeaders = new Headers((fetchSpy.mock.calls[1]?.[1] as RequestInit)?.headers);
    expect(batchHeaders.get('x-build-id')).toBe('build_42');
    expect(isReloadRequired()).toBe(true);

    setReloadRequired(false);
    Reflect.deleteProperty(window, '__REKNEW_BUILD_ID__');
    fetchSpy.mockRestore();
  });

  it('does not mirror bare keys without colons to :{} entries on setEntryData or setEntryError', () => {
    const cache = createDataCache();

    cache.setEntryData('soloLoader', { count: 1 });
    expect(cache.getSnapshot('soloLoader').status).toBe('resolved');
    expect(cache.getSnapshot('soloLoader:{}').status).toBe('pending');

    cache.setEntryError('errLoader', new Error('boom'));
    expect(cache.getSnapshot('errLoader').status).toBe('error');
    expect(cache.getSnapshot('errLoader:{}').status).toBe('pending');

    const dynamicCache = createDataCache();
    dynamicCache.setEntryData(
      'postLoader:{"id":"123"}',
      { id: '123', title: 'Canonical Only' },
      { scope: 'public' },
    );
    expect(dynamicCache.getActionTargetKeys?.()).toEqual(['postLoader:{"id":"123"}']);
  });

  it('hydrates initial userScope silently via hydrateUserScope without firing listeners, purging private entries, or overwriting an existing scope', () => {
    const onUserScopeChange = vi.fn();
    const cache = createDataCache({ onUserScopeChange });
    const subListener = vi.fn();
    cache.subscribeUserScope?.(subListener);

    cache.setEntryData('privCart:{}', { items: ['p1'] }, { scope: 'private' });
    cache.setEntryData('pubList:{}', { items: ['a'] }, { scope: 'public' });

    cache.hydrateUserScope('hmac_u1');
    expect(cache.getUserScope()).toBe('hmac_u1');
    expect(onUserScopeChange).not.toHaveBeenCalled();
    expect(subListener).not.toHaveBeenCalled();
    expect(cache.getSnapshot('privCart:{}').status).toBe('resolved');

    cache.hydrateUserScope('guest');
    expect(cache.getUserScope()).toBe('hmac_u1');
    expect(onUserScopeChange).not.toHaveBeenCalled();
    expect(subListener).not.toHaveBeenCalled();
    expect(cache.getSnapshot('privCart:{}').status).toBe('resolved');
  });

  it('clears private inFlightPromises and activeRevTokens on clearPrivateCache, and discards out-of-order private-batch responses', async () => {
    vi.useRealTimers();
    const cache = createDataCache({
      fetcher: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ status: 200, data: { stale: true } }), 40);
        }),
    });
    cache.setUserScope('user_a');
    cache.addRevisionToken('rev_secret', ['tag:1'], Date.now() + 10_000);

    const loader: LoaderClientProxy<Record<string, never>, { stale: boolean }> = {
      id: 'privInflightLogoutLoader',
      options: { scope: 'private', staleTime: 0, gcTime: 60_000 },
      read: () => ({ stale: false }),
    };

    const p = cache.getOrCreatePromise(loader, {}, 'privInflightLogoutLoader:{}');
    cache.clearPrivateCache('guest');
    await expect(p).rejects.toThrow();
    expect(cache.getRevisionTokenForTags(['tag:1'])).toBeUndefined();

    const originalFetch = globalThis.fetch;
    let callIdx = 0;
    let resolveFirst: ((res: Response) => void) | undefined;
    globalThis.fetch = vi.fn(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            userScope: 'user_b',
            notModified: [],
            updated: { 'bLoader:{}': { data: { b: 2 }, etag: 'W/"b"', tags: [] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }) as unknown as typeof fetch;

    try {
      const batchCache = createDataCache();
      batchCache.setUserScope('user_a');
      const scheduler = batchCache.getBatchScheduler?.();
      expect(scheduler).toBeDefined();
      if (!scheduler) {
        throw new Error('Expected batch scheduler');
      }
      const firstBatch = scheduler.scheduleDetailed({ loaderId: 'aLoader', args: {} });
      void scheduler.flush();

      const secondBatch = scheduler.scheduleDetailed({ loaderId: 'bLoader', args: {} });
      await scheduler.flush();
      expect(await secondBatch).toMatchObject({ status: 200, data: { b: 2 } });

      resolveFirst?.(
        new Response(
          JSON.stringify({
            userScope: 'user_a',
            notModified: [],
            updated: { 'aLoader:{}': { data: { a: 1 }, etag: 'W/"a"', tags: [] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await expect(firstBatch).rejects.toThrow('Stale userScope batch discarded');
      expect(batchCache.getUserScope()).toBe('user_b');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('protects newer applyActionSuccess from delayed GET, refetches unconditionally on 304 after eviction, handles colon loaderIds, defaults setData to private, and keeps pending when applyOptimistic returns undefined', async () => {
    let resolveDelayedGet: ((val: { status: number; data?: unknown }) => void) | undefined;
    let fetchCalls = 0;
    const cache = createDataCache({
      fetcher: async (loaderId, _args, opts) => {
        fetchCalls += 1;
        if (loaderId === 'raceLoader') {
          return new Promise((resolve) => {
            resolveDelayedGet = resolve;
          });
        }
        if (loaderId === 'evict304Loader') {
          if (opts.etag) {
            return { status: 304 };
          }
          return { status: 200, data: { recovered: true }, etag: 'W/"rec"' };
        }
        return { status: 200, data: { id: loaderId, refreshed: true } };
      },
    });

    const raceLoader: LoaderClientProxy<Record<string, never>, { v: string }> = {
      id: 'raceLoader',
      options: { scope: 'public', staleTime: 60_000, gcTime: 60_000 },
      read: () => ({ v: '' }),
    };

    const getPromise = cache.getOrCreatePromise(raceLoader, {}, 'raceLoader:{}');
    cache.applyActionSuccess(
      { 'raceLoader:{}': { data: { v: 'action-fresh' }, scope: 'public' } },
      [],
    );
    resolveDelayedGet?.({ status: 200, data: { v: 'delayed-stale' } });
    await getPromise;
    expect(cache.getData(raceLoader, {})).toEqual({ v: 'action-fresh' });

    const evictLoader: LoaderClientProxy<Record<string, never>, { recovered: boolean }> = {
      id: 'evict304Loader',
      options: { scope: 'public', staleTime: 0, gcTime: 60_000 },
      read: () => ({ recovered: false }),
    };
    cache.setEntryData(
      'evict304Loader:{}',
      { recovered: false },
      { etag: 'W/"old"', scope: 'public' },
    );
    const p304 = cache.getOrCreatePromise(evictLoader, {}, 'evict304Loader:{}');
    cache.clearPrivateCache();
    const unsubEvict = cache.subscribeKey('evict304Loader:{}', () => {});
    unsubEvict();
    await p304;
    expect(fetchCalls).toBeGreaterThanOrEqual(2);

    const colonTag = 'colon-tag' as unknown as import('../../packages/reknew/src/types').CacheTag;
    cache.setEntryData('ns:item:{"id":"1"}', { old: true }, { tags: [colonTag], scope: 'public' });
    const unsubColon = cache.subscribeKey('ns:item:{"id":"1"}', () => {});
    await cache.invalidate(colonTag);
    expect(cache.getSnapshot('ns:item:{"id":"1"}').data).toEqual({
      id: 'ns:item',
      refreshed: true,
    });
    unsubColon();

    const defaultScopeLoader: LoaderClientProxy<Record<string, never>, { priv: boolean }> = {
      id: 'defaultScopeSetDataLoader',
      options: { staleTime: 0, gcTime: 60_000 } as LoaderClientProxy<
        Record<string, never>,
        { priv: boolean }
      >['options'],
      read: () => ({ priv: true }),
    };
    cache.setData(defaultScopeLoader, {}, { priv: true });
    cache.clearPrivateCache('guest');
    expect(cache.getSnapshot('defaultScopeSetDataLoader:{}').status).toBe('pending');

    cache.applyOptimistic('optUndefined:{}', () => undefined as unknown);
    expect(cache.getSnapshot('optUndefined:{}').status).toBe('pending');
  });

  it('retains switched-user private-batch data, resets ErrorEnvelope via clearErrorEntries, clears ephemeral envelopes on logout, and rejects non-200 304 fallback', async () => {
    vi.useRealTimers();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          userScope: 'user_b',
          notModified: [],
          updated: {
            'switchedPrivLoader:{}': { data: { user: 'Bob' }, etag: 'W/"bob"', tags: [] },
          },
          errors: {},
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      const switchCache = createDataCache({
        userScope: 'user_a',
        batchSchedulerOptions: { delayMs: 0 },
      });
      switchCache.setEntryData(
        'switchedPrivLoader:{}',
        { user: 'Alice' },
        { scope: 'private', staleTime: 0 },
      );
      const privLoader: LoaderClientProxy<Record<string, never>, { user: string }> = {
        id: 'switchedPrivLoader',
        options: { scope: 'private', staleTime: 0, gcTime: 60_000 },
        read: () => ({ user: '' }),
      };

      const val = await switchCache.fetch(privLoader, {});
      expect(val).toEqual({ user: 'Bob' });
      expect(switchCache.getUserScope()).toBe('user_b');
      expect(switchCache.getData(privLoader, {})).toEqual({ user: 'Bob' });
    } finally {
      globalThis.fetch = originalFetch;
    }

    let attempt = 0;
    const errCache = createDataCache({
      fetcher: async () => {
        attempt += 1;
        if (attempt === 1) {
          return {
            status: 200,
            data: { $type: 'error', message: 'boom' },
          };
        }
        return {
          status: 200,
          data: { ok: true },
        };
      },
    });
    const envLoader: LoaderClientProxy<Record<string, never>, { ok: boolean }> = {
      id: 'envResetLoader',
      options: { scope: 'public', staleTime: 60_000, gcTime: 60_000 },
      read: () => ({ ok: false }),
    };

    const firstRes = await errCache.fetch(envLoader, {});
    expect((firstRes as unknown as { $type?: string }).$type).toBe('error');
    errCache.clearErrorEntries?.('envResetLoader:');
    const secondRes = await errCache.fetch(envLoader, {});
    expect(secondRes).toEqual({ ok: true });

    let logoutAttempt = 0;
    const logoutCache = createDataCache({
      userScope: 'user_a',
      fetcher: async () => {
        logoutAttempt += 1;
        if (logoutAttempt === 1) {
          return { status: 200, data: { $type: 'redirect', location: '/login', status: 302 } };
        }
        return { status: 200, data: { ok: true } };
      },
    });
    const privEnvLoader: LoaderClientProxy<Record<string, never>, { ok: boolean }> = {
      id: 'privEnvLogoutLoader',
      options: { scope: 'private', staleTime: 60_000, gcTime: 60_000 },
      read: () => ({ ok: false }),
    };
    const r1 = await logoutCache.fetch(privEnvLoader, {});
    expect((r1 as unknown as { $type?: string }).$type).toBe('redirect');
    logoutCache.clearPrivateCache('guest');
    const r2 = await logoutCache.fetch(privEnvLoader, {});
    expect(r2).toEqual({ ok: true });

    const fallbackCache = createDataCache({
      fetcher: async (_id, _args, opts) => {
        if (opts.etag) {
          return { status: 304 };
        }
        return { status: 500 };
      },
    });
    const fbLoader: LoaderClientProxy<Record<string, never>, { ok: boolean }> = {
      id: 'fallback500Loader',
      options: { scope: 'public', staleTime: 0, gcTime: 60_000 },
      read: () => ({ ok: false }),
    };
    fallbackCache.setEntryData(
      'fallback500Loader:{}',
      { ok: true },
      { etag: 'W/"1"', scope: 'public' },
    );
    fallbackCache.setEntryError('fallback500Loader:{}', new Error('prev'));
    const fbP = fallbackCache.getOrCreatePromise(fbLoader, {}, 'fallback500Loader:{}');
    await expect(fbP).rejects.toThrow(/status 500/);
  });

  it('handles 304 fallback failure, logout race, notModified scope switch, and out-of-order batch rejection', async () => {
    vi.useRealTimers();
    const errFallbackCache = createDataCache({
      fetcher: async (_id, _args, opts) => {
        if (opts.etag) {
          return { status: 304 };
        }
        throw new Error('fallback network failure');
      },
    });
    const errFbLoader: LoaderClientProxy<Record<string, never>, { ok: boolean }> = {
      id: 'errFbLoader',
      options: { scope: 'public', staleTime: 0, gcTime: 60_000 },
      read: () => ({ ok: false }),
    };
    errFallbackCache.setEntryData(
      'errFbLoader:{}',
      { ok: true },
      { etag: 'W/"1"', scope: 'public' },
    );
    errFallbackCache.setEntryError('errFbLoader:{}', new Error('prev'));
    await expect(
      errFallbackCache.getOrCreatePromise(errFbLoader, {}, 'errFbLoader:{}'),
    ).rejects.toThrow('fallback network failure');
    expect(errFallbackCache.getSnapshot('errFbLoader:{}').status).toBe('error');

    let resolveFallback!: (v: { status: number; data: { user: string } }) => void;
    const logoutRaceCache = createDataCache({
      fetcher: (_id, _args, opts) => {
        if (opts.etag) {
          return Promise.resolve({ status: 304 });
        }
        return new Promise((resolve) => {
          resolveFallback = resolve;
        });
      },
    });
    logoutRaceCache.setUserScope('u_alice');
    const privFbLoader: LoaderClientProxy<Record<string, never>, { user: string }> = {
      id: 'privFbLogoutLoader',
      options: { scope: 'private', staleTime: 0, gcTime: 60_000 },
      read: () => ({ user: '' }),
    };
    logoutRaceCache.setEntryData(
      'privFbLogoutLoader:{}',
      { user: 'alice' },
      { etag: 'W/"a"', scope: 'private' },
    );
    logoutRaceCache.setEntryError('privFbLogoutLoader:{}', new Error('force-fallback'));
    const raceP = logoutRaceCache.getOrCreatePromise(privFbLoader, {}, 'privFbLogoutLoader:{}');
    await new Promise((r) => setTimeout(r, 10));
    logoutRaceCache.clearPrivateCache('guest');
    resolveFallback({ status: 200, data: { user: 'alice' } });
    await expect(raceP).rejects.toThrow('Stale userScope response discarded');
    expect(logoutRaceCache.getSnapshot('privFbLogoutLoader:{}').data).toBeUndefined();

    const originalFetch = globalThis.fetch;
    try {
      let callIndex = 0;
      let resolveFirst!: (res: Response) => void;
      globalThis.fetch = vi.fn(() => {
        callIndex += 1;
        if (callIndex === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (callIndex === 2) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                userScope: 'u_bob',
                notModified: ['nmLoader:{}'],
                updated: {},
                errors: {},
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              userScope: 'u_bob',
              notModified: [],
              updated: { 'nmLoader:{}': { data: { name: 'bob' }, etag: 'W/"b"', tags: [] } },
              errors: {},
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }) as unknown as typeof fetch;

      const batchCache = createDataCache({
        batchSchedulerOptions: { delayMs: 0 },
      });
      batchCache.setUserScope('u_alice');
      const nmLoaderA: LoaderClientProxy<Record<string, never>, { name: string }> = {
        id: 'nmLoaderA',
        options: { scope: 'private', staleTime: 0, gcTime: 60_000 },
        read: () => ({ name: '' }),
      };
      const nmLoader: LoaderClientProxy<Record<string, never>, { name: string }> = {
        id: 'nmLoader',
        options: { scope: 'private', staleTime: 0, gcTime: 60_000 },
        read: () => ({ name: '' }),
      };

      const p1 = batchCache.fetch(nmLoaderA, {});
      await new Promise((r) => setTimeout(r, 5));
      const p2 = batchCache.fetch(nmLoader, {});
      const r2 = await p2;
      expect(r2).toEqual({ name: 'bob' });

      resolveFirst(
        new Response(
          JSON.stringify({
            userScope: 'u_alice',
            notModified: [],
            updated: { 'nmLoaderA:{}': { data: { name: 'alice' }, etag: 'W/"a"', tags: [] } },
            errors: {},
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      await expect(p1).rejects.toThrow('Stale userScope batch discarded');
      expect(batchCache.getSnapshot('nmLoader:{}').data).toEqual({ name: 'bob' });
      expect(batchCache.getSnapshot('nmLoaderA:{}').error?.message).toBe(
        'Stale userScope batch discarded',
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('clears ephemeralControlEnvelopes on invalidate() and applyActionSuccess()', async () => {
    let callCount = 0;
    const itemLoader: LoaderClientProxy<{ id: string }, { id: string; title: string }> = {
      id: 'ephemeralItemLoader',
      options: { scope: 'public', staleTime: 60_000, gcTime: 60_000 },
      read: () => ({ id: '1', title: '' }),
    };

    const c = createDataCache({
      fetcher: async () => {
        callCount += 1;
        if (callCount === 1 || callCount === 3) {
          return { status: 200, data: { $type: 'notFound' }, tags: ['item:1'] };
        }
        return { status: 200, data: { id: '1', title: `Found #${callCount}` }, tags: ['item:1'] };
      },
    });

    const first = await c.fetch(itemLoader, { id: '1' });
    expect(first).toEqual({ $type: 'notFound' });
    expect(await c.fetch(itemLoader, { id: '1' })).toEqual({ $type: 'notFound' });
    expect(callCount).toBe(1);

    await c.invalidate(itemLoader, { id: '1' });
    const second = await c.fetch(itemLoader, { id: '1' });
    expect(second).toEqual({ id: '1', title: 'Found #2' });
    expect(callCount).toBe(2);

    const c2 = createDataCache({
      fetcher: async () => {
        callCount += 1;
        if (callCount === 3) {
          return { status: 200, data: { $type: 'notFound' }, tags: ['item:2'] };
        }
        return { status: 200, data: { id: '2', title: `Found #${callCount}` }, tags: ['item:2'] };
      },
    });

    expect(await c2.fetch(itemLoader, { id: '2' })).toEqual({ $type: 'notFound' });
    c2.applyActionSuccess({}, ['item:2']);
    expect(await c2.fetch(itemLoader, { id: '2' })).toEqual({ id: '2', title: 'Found #4' });
  });

  it('invalidates entries matching invalidatedKeys and deduplicates tag+key revalidations', async () => {
    vi.useRealTimers();
    let noTagCalls = 0;
    let bothCalls = 0;

    const c = createDataCache({
      fetcher: async (loaderId) => {
        if (loaderId === 'noTagLoader') {
          noTagCalls += 1;
          return { status: 200, data: { v: noTagCalls }, tags: [] };
        }
        bothCalls += 1;
        return { status: 200, data: { v: bothCalls }, tags: ['tag:shared'] };
      },
    });

    const unsubNoTag = c.subscribeKey('noTagLoader:{"id":"1"}', () => {});
    const unsubBoth = c.subscribeKey('bothMatchLoader:{}', () => {});

    c.setEntryData('noTagLoader:{"id":"1"}', { v: 0 }, { scope: 'private', tags: [] });
    c.setEntryData('bothMatchLoader:{}', { v: 0 }, { scope: 'private', tags: ['tag:shared'] });

    c.applyActionSuccess({}, ['tag:shared'], undefined, true, undefined, [
      'noTagLoader:{"id":"1"}',
      'bothMatchLoader:{}',
    ]);

    await new Promise((r) => setTimeout(r, 20));
    expect(noTagCalls).toBe(1);
    expect(bothCalls).toBe(1);

    unsubNoTag();
    unsubBoth();
  });

  it('preserves resolved data when background SWR revalidation returns non-200 status', async () => {
    vi.useRealTimers();
    let calls = 0;
    const swrLoader: LoaderClientProxy<{ id: string }, { id: string; title: string }> = {
      id: 'swrNon200Loader',
      options: { scope: 'public', staleTime: 0, gcTime: 60_000 },
      read: () => ({ id: '1', title: '' }),
    };

    const c = createDataCache({
      fetcher: async () => {
        calls += 1;
        if (calls === 1) {
          return { status: 200, data: { id: '1', title: 'Initial Title' }, tags: [] };
        }
        return { status: 500 };
      },
    });

    const key = c.getMemoizedKey(swrLoader.id, { id: '1' });
    await c.fetch(swrLoader, { id: '1' });
    expect(c.getSnapshot(key).status).toBe('resolved');
    expect(c.getSnapshot(key).data).toEqual({ id: '1', title: 'Initial Title' });

    c.checkAndRevalidateIfStale(swrLoader, { id: '1' }, key);
    await new Promise((r) => setTimeout(r, 20));

    expect(calls).toBe(2);
    expect(c.getSnapshot(key).status).toBe('resolved');
    expect(c.getSnapshot(key).data).toEqual({ id: '1', title: 'Initial Title' });
  });

  it('does not corrupt resolved data or snapshot when a superseded inFlight promise rejects after setEntryData', async () => {
    vi.useRealTimers();
    let rejectNetwork!: (err: unknown) => void;
    const netLoader: LoaderClientProxy<{ id: string }, { v: string }> = {
      id: 'inFlightGuardLoader',
      options: { scope: 'public', staleTime: 60_000, gcTime: 60_000 },
      read: () => ({ v: '' }),
    };

    const c = createDataCache({
      fetcher: () =>
        new Promise((_resolve, reject) => {
          rejectNetwork = reject;
        }),
    });

    const key = c.getMemoizedKey(netLoader.id, { id: '1' });
    const pendingPromise = c.fetch(netLoader, { id: '1' });

    c.setEntryData(key, { v: 'authoritative' }, { scope: 'public', staleTime: 60_000 });
    expect(c.getSnapshot(key).status).toBe('resolved');
    expect(c.getSnapshot(key).data).toEqual({ v: 'authoritative' });

    rejectNetwork(new Error('late network failure'));
    await expect(pendingPromise).rejects.toThrow('late network failure');
    await new Promise((r) => setTimeout(r, 10));

    expect(c.getSnapshot(key).status).toBe('resolved');
    expect(c.getSnapshot(key).data).toEqual({ v: 'authoritative' });
  });

  it('returns accurate keys when alternating two distinct object references for the same loaderId', () => {
    const c = createDataCache();
    const argsA = { id: 'a' };
    const argsB = { id: 'b' };

    expect(c.getMemoizedKey('altLoader', argsA)).toBe('altLoader:{"id":"a"}');
    expect(c.getMemoizedKey('altLoader', argsB)).toBe('altLoader:{"id":"b"}');
    expect(c.getMemoizedKey('altLoader', argsA)).toBe('altLoader:{"id":"a"}');
    expect(c.getMemoizedKey('altLoader', argsB)).toBe('altLoader:{"id":"b"}');
  });

  it('defaults scope to private fail-closed in setEntryData, setEntryError, and applyActionSuccess', () => {
    const c = createDataCache();
    c.hydrateUserScope('user_1');

    c.setEntryData('noScopeData:{}', { ok: true });
    c.setEntryError('noScopeErr:{}', new Error('boom'));
    c.applyActionSuccess({ 'noScopeAction:{}': { data: { saved: true } } }, []);
    c.setEntryData('explicitPub:{}', { pub: true }, { scope: 'public' });

    c.setUserScope('guest');

    expect(c.getSnapshot('noScopeData:{}').status).toBe('pending');
    expect(c.getSnapshot('noScopeErr:{}').status).toBe('pending');
    expect(c.getSnapshot('noScopeAction:{}').status).toBe('pending');
    expect(c.getSnapshot('explicitPub:{}').status).toBe('resolved');
  });

  it('preserves existing data when setData updater returns undefined', () => {
    const c = createDataCache();
    const itemLoader: LoaderClientProxy<{ id: string }, { id: string; name: string }> = {
      id: 'itemLoader',
      options: { scope: 'public', staleTime: 60_000, gcTime: 60_000 },
      read: () => ({ id: '1', name: 'KeepMe' }),
    };

    c.setData(itemLoader, { id: '1' }, { id: '1', name: 'KeepMe' });
    c.setData(itemLoader, { id: '1' }, () => undefined);

    expect(c.getData(itemLoader, { id: '1' })).toEqual({ id: '1', name: 'KeepMe' });
  });

  it('preserves existing baseData when applyOptimistic updater returns undefined', () => {
    const c = createDataCache();
    c.setEntryData('keep:{}', { id: '1', name: 'KeepMe' }, { scope: 'public' });

    c.applyOptimistic('keep:{}', () => undefined);

    const snapshot = c.getSnapshot('keep:{}');
    expect(snapshot.status).toBe('resolved');
    expect(snapshot.data).toEqual({ id: '1', name: 'KeepMe' });
  });

  it('resolves to undefined with status resolved when fetcher returns status 200 and data undefined', async () => {
    const undefLoader: LoaderClientProxy<Record<string, never>, undefined> = {
      id: 'undefLoader',
      options: { scope: 'public', staleTime: 60_000, gcTime: 60_000 },
      read: () => undefined,
    };

    const c = createDataCache({
      fetcher: async () => ({ status: 200, data: undefined }),
    });

    const result = await c.fetch(undefLoader, {});
    expect(result).toBeUndefined();

    const key = c.getMemoizedKey(undefLoader.id, {});
    const snapshot = c.getSnapshot(key);
    expect(snapshot.status).toBe('resolved');
    expect(snapshot.data).toBeUndefined();
  });

  it('deduplicates concurrent refetchEntryWithGuards calls via inFlightPromises when invalidate is called twice', async () => {
    let resolveFetch!: (val: { status: number; data: unknown }) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<{ status: number; data: unknown }>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const c = createDataCache({ fetcher });
    const key = 'dedupLoader:{}';
    c.setEntryData(key, { count: 1 }, { scope: 'public', tags: ['items'], staleTime: 60_000 });
    const unsub = c.subscribeKey(key, () => {});

    const p1 = c.invalidate('items' as CacheTag);
    const p2 = c.invalidate('items' as CacheTag);

    expect(fetcher).toHaveBeenCalledTimes(1);

    resolveFetch({ status: 200, data: { count: 2 } });
    await Promise.all([p1, p2]);

    expect(c.getSnapshot(key).data).toEqual({ count: 2 });
    unsub();
  });

  it('preserves resolved UI and data when background refetch triggered by invalidate throws', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('background network failure'));
    const c = createDataCache({ fetcher });
    const key = 'bgFailLoader:{}';
    c.setEntryData(
      key,
      { title: 'Stable UI' },
      { scope: 'public', tags: ['posts'], staleTime: 60_000 },
    );
    const unsub = c.subscribeKey(key, () => {});

    await c.invalidate('posts' as CacheTag);

    const snapshot = c.getSnapshot(key);
    expect(snapshot.status).toBe('resolved');
    expect(snapshot.data).toEqual({ title: 'Stable UI' });
    unsub();
  });

  it('invalidates parameterized entries via bare colon-containing loaderId in applyActionSuccess', async () => {
    vi.useRealTimers();
    const fetcher = vi.fn().mockResolvedValue({ status: 200, data: { id: '1', fresh: true } });
    const c = createDataCache({ fetcher });
    const key = 'ns:posts:{"id":"1"}';
    c.setEntryData(key, { id: '1', fresh: false }, { scope: 'public', staleTime: 60_000 });
    const unsub = c.subscribeKey(key, () => {});

    c.applyActionSuccess({}, [], undefined, true, undefined, ['ns:posts']);
    await new Promise((r) => setTimeout(r, 10));

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(c.getSnapshot(key).data).toEqual({ id: '1', fresh: true });
    unsub();
  });

  it('resolves concurrent fetch during invalidate refetch with actual data and React 19 Thenable metadata', async () => {
    let resolveFetch!: (val: { status: number; data: { count: number } }) => void;
    const fetcher = vi.fn().mockImplementation(
      () =>
        new Promise<{ status: number; data: { count: number } }>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const c = createDataCache({ fetcher });
    const itemsLoader = {
      id: 'itemsLoader',
      scope: 'public' as const,
      read: () => ({ count: 1 }),
      prefetch: () => {},
      key: () => 'itemsLoader:{}',
    };
    const key = 'itemsLoader:{}';
    c.setEntryData(key, { count: 1 }, { scope: 'public', tags: ['items'], staleTime: 60_000 });
    const unsub = c.subscribeKey(key, () => {});

    const invalidatePromise = c.invalidate('items' as CacheTag);
    const concurrentPromise = c.fetch(itemsLoader as never, {}) as Promise<unknown> & {
      status?: string;
      value?: unknown;
    };

    resolveFetch({ status: 200, data: { count: 2 } });
    await invalidatePromise;
    const resolvedData = await concurrentPromise;

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(resolvedData).toEqual({ count: 2 });
    expect(concurrentPromise.status).toBe('fulfilled');
    expect(concurrentPromise.value).toEqual({ count: 2 });
    unsub();
  });
});
