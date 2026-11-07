import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';
import type { CacheTag, LoaderClientProxy, RouteManifest } from '../../packages/reknew/src/types';

describe('SSR initialCache TTL and metadata preservation', () => {
  it('preserves etag, tags, serverStaleTime, and staleTime in initialCache during streaming SSR', async () => {
    const dummyServerLoader = serverLoader(async () => [{ id: '1', title: 'SSR Post' }], {
      id: 'postsLoader_ttl',
      scope: 'public',
      staleTime: 45000,
      serverStaleTime: 60000,
      cacheTag: () => ['posts-tag' as CacheTag],
    });

    const routeItem = {
      id: 'route_posts',
      pattern: '/posts',
      component: () => React.createElement('div', null, 'Posts Page'),
      loaders: [dummyServerLoader],
    };

    const mockManifest: RouteManifest = {
      routes: [routeItem],
      match(pathname: string) {
        if (pathname === '/posts') {
          return {
            ...routeItem,
            params: {},
          };
        }
        return null;
      },
    };

    const req = new Request('http://localhost:3000/posts');
    const res = await handleSsr(req, {
      manifest: mockManifest,
      bootstrapModules: ['/client.js'],
    });
    expect(res.status).toBe(200);

    const html = await res.text();
    const cacheMatch = html.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    expect(cacheMatch).not.toBeNull();

    const cacheJson = JSON.parse(cacheMatch?.[1] ?? '{}');
    const entry = cacheJson['postsLoader_ttl:{}'];
    expect(entry).toBeDefined();
    expect(entry.data).toEqual([{ id: '1', title: 'SSR Post' }]);
    expect(entry.etag).toMatch(/^W\/"[a-f0-9]+"/);
    expect(entry.tags).toEqual(['posts-tag']);
    expect(entry.serverStaleTime).toBe(60000);
    expect(entry.staleTime).toBe(45000);
  });

  it('does not revalidate immediately after hydration when loader has remaining staleTime', () => {
    const fetcher = vi.fn();
    const cache = createDataCache({ fetcher });

    const loader: LoaderClientProxy<void, { ok: boolean }> = {
      id: 'freshLoader',
      options: { scope: 'public', staleTime: 30000, gcTime: 300000 },
      read: () => ({ ok: true }),
    };

    const key = cache.getMemoizedKey(loader.id, undefined);
    cache.setEntryData(
      key,
      { ok: true },
      {
        etag: 'W/"fresh"',
        tags: ['fresh-tag'],
        staleTime: 30000,
        serverRemainingTtlMs: 30000,
      },
    );

    cache.checkAndRevalidateIfStale(loader, undefined, key);
    expect(fetcher).toHaveBeenCalledTimes(0);
  });
});
