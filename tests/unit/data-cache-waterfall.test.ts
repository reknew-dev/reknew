import { describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';

describe('DataCache unhoisted dynamic loader tracking', () => {
  it('tracks hoisted loader keys and marks unhoisted loaders on cache miss during render', async () => {
    const fetcher = vi.fn().mockImplementation(async (loaderId, args) => {
      return {
        status: 200,
        data: { loaderId, args },
        etag: 'W/"etag"',
        serverRemainingTtlMs: 60000,
      };
    });

    const cache = createDataCache({ fetcher });

    const hoistedKey1 = cache.getMemoizedKey('hoistedLoader', { page: 1 });
    const hoistedKey2 = cache.getMemoizedKey('sessionLoader', {});

    cache.trackHoistedKeys?.([hoistedKey1, hoistedKey2]);

    expect(cache.isHoistedKey?.(hoistedKey1)).toBe(true);
    expect(cache.isHoistedKey?.(hoistedKey2)).toBe(true);
    expect(cache.isHoistedKey?.('unhoistedLoader:{"filter":"custom"}')).toBe(false);

    const loaderProxy1 = {
      id: 'hoistedLoader',
      options: { scope: 'public' as const, staleTime: 60000 },
      read: () => undefined,
    };
    await cache.getOrCreatePromise(loaderProxy1, { page: 1 }, hoistedKey1);

    expect(cache.getUnhoistedKeys?.().size).toBe(0);

    const dynamicKey = cache.getMemoizedKey('unhoistedLoader', { filter: 'custom' });
    const loaderProxy2 = {
      id: 'unhoistedLoader',
      options: { scope: 'private' as const, staleTime: 60000 },
      read: () => undefined,
    };
    await cache.getOrCreatePromise(loaderProxy2, { filter: 'custom' }, dynamicKey);

    expect(cache.getUnhoistedKeys?.().has(dynamicKey)).toBe(true);
    expect(cache.getUnhoistedKeys?.().size).toBe(1);
  });

  it('does not mark keys as unhoisted during cache.prefetch', async () => {
    const fetcher = vi.fn().mockImplementation(async (loaderId, args) => {
      return {
        status: 200,
        data: { loaderId, args },
        etag: 'W/"etag"',
        serverRemainingTtlMs: 60000,
      };
    });

    const cache = createDataCache({ fetcher });
    cache.trackHoistedKeys?.(['hoistedKey:{}']);

    const prefetchLoader = {
      id: 'otherRouteLoader',
      options: { scope: 'public' as const, staleTime: 60000 },
      read: () => undefined,
    };

    cache.prefetch(prefetchLoader, {});
    await Promise.resolve();

    expect(cache.getUnhoistedKeys?.().size).toBe(0);
  });
});
