import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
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

  it('executes hoisted loaders in parallel and deduplicates shared head.loader execution', async () => {
    let headRuns = 0;
    const sharedHeadLoader = serverLoader(
      async () => {
        headRuns += 1;
        return { title: 'Parallel Title' };
      },
      { id: 'parallelHeadSharedLoader', scope: 'public', serverStaleTime: 60_000 },
    );
    const firstLoader = serverLoader(
      async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { first: true };
      },
      { id: 'parallelFirstLoader', scope: 'public', serverStaleTime: 60_000 },
    );
    const secondLoader = serverLoader(
      async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { list: [1, 2] };
      },
      { id: 'parallelSecondLoader', scope: 'public', serverStaleTime: 60_000 },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/parallel-loaders') {
          return {
            id: 'parallel-loaders',
            pattern: '^/parallel-loaders$',
            params: {},
            component: () => null,
            head: {
              loader: sharedHeadLoader,
              resolve: async ({ data }) => ({
                title: (data as { title: string }).title,
              }),
            },
            loaders: [sharedHeadLoader, firstLoader, secondLoader],
          };
        }
        return null;
      },
    };

    const start = performance.now();
    const res = await handleSsr(new Request('https://example.com/parallel-loaders'), {
      manifest,
      serverMemoryCache: createServerMemoryCache(),
    });
    const elapsedMs = performance.now() - start;

    expect(res.status).toBe(200);
    expect(headRuns).toBe(1);
    expect(elapsedMs).toBeLessThan(70);
  });
});
