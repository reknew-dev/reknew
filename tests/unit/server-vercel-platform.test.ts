import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  createEdgeHandler,
  createTag,
  createVercelPlatformAdapter,
  invalidate,
  serverLoader,
  type VercelFunctionsModuleLike,
} from '../../packages/reknew/src/server/index';

const vercelArticlesTag = createTag(() => 'articles');

const vercelArticlesLoader = serverLoader(async () => ({ items: ['v1', 'v2'] }), {
  id: 'vercelArticlesLoader',
  scope: 'public',
  serverStaleTime: 60_000,
  serverSwrTime: 120_000,
  cacheTag: () => [vercelArticlesTag()],
});

const vercelInvalidateApi = {
  POST: () => {
    invalidate('articles');
    return Response.json({ invalidated: true });
  },
};

function VercelArticlesPage() {
  const data = vercelArticlesLoader.read();
  return React.createElement('p', null, `Items:${data.items.length}`);
}

describe('createVercelPlatformAdapter', () => {
  it('wires Runtime Cache, Vercel CDN headers, and expireTag + invalidateByTag purging', async () => {
    const cacheBacking = new Map<string, unknown>();
    const cacheGetSpy = vi.fn(async (key: string) => cacheBacking.get(key) ?? null);
    const cacheSetSpy = vi.fn(async (key: string, entry: unknown) => {
      cacheBacking.set(key, entry);
    });
    const cacheDeleteSpy = vi.fn(async (key: string) => {
      cacheBacking.delete(key);
    });
    const expireTagSpy = vi.fn(async (_tag: string | string[]) => {});
    const invalidateByTagSpy = vi.fn(async (_tag: string | string[]) => {});
    const waitUntilSpy = vi.fn((_promise: Promise<unknown>) => {});

    const mockVercelFunctions: VercelFunctionsModuleLike = {
      getCache: () => ({
        get: cacheGetSpy,
        set: cacheSetSpy,
        delete: cacheDeleteSpy,
        expireTag: expireTagSpy,
      }),
      invalidateByTag: invalidateByTagSpy,
      waitUntil: waitUntilSpy,
    };

    const platform = createVercelPlatformAdapter({
      namespace: 'test-ns',
      vercelFunctions: mockVercelFunctions,
    });

    expect(platform.name).toBe('vercel');

    const handler = createEdgeHandler({
      mode: 'serverless',
      secrets: ['vercel-secret'],
      platform,
      manifest: {
        routes: [
          {
            id: 'vercel-articles',
            pattern: '/articles',
            component: VercelArticlesPage,
            loaders: [vercelArticlesLoader],
          },
        ],
        apiRoutes: [
          {
            id: 'api-vercel-purge',
            pattern: '/api/purge',
            handlers: vercelInvalidateApi,
          },
        ],
        match: (pathname: string) =>
          pathname === '/articles'
            ? {
                id: 'vercel-articles',
                pattern: '/articles',
                params: {},
                component: VercelArticlesPage,
                loaders: [vercelArticlesLoader],
              }
            : null,
        matchApi: (pathname: string) =>
          pathname === '/api/purge'
            ? {
                id: 'api-vercel-purge',
                pattern: '/api/purge',
                params: {},
                handlers: vercelInvalidateApi,
              }
            : null,
      },
      loaders: { vercelArticlesLoader },
    });

    const firstRes = await handler.fetch(new Request('https://vercel.example.com/articles'));
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get('Vercel-Cache-Tag')).toBe('articles');
    expect(firstRes.headers.get('Vercel-CDN-Cache-Control')).toBe(
      'public, s-maxage=60, stale-while-revalidate=120',
    );
    expect(firstRes.headers.get('Cache-Control')).toContain('max-age=0');
    expect(cacheSetSpy).toHaveBeenCalled();

    const secondRes = await handler.fetch(new Request('https://vercel.example.com/articles'));
    expect(secondRes.status).toBe(200);
    expect(cacheGetSpy).toHaveBeenCalled();

    const purgeRes = await handler.fetch(
      new Request('https://vercel.example.com/api/purge', {
        method: 'POST',
        headers: { Origin: 'https://vercel.example.com' },
      }),
    );
    expect(purgeRes.status).toBe(200);
    expect(expireTagSpy).toHaveBeenCalledWith(['articles']);
    expect(invalidateByTagSpy).toHaveBeenCalledWith(['articles']);

    platform.waitUntil?.(Promise.resolve('bg'));
    expect(waitUntilSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back safely when @vercel/functions is not installed', async () => {
    const platform = createVercelPlatformAdapter();

    expect(platform.name).toBe('vercel');
    await expect(platform.cacheStore?.get('k')).resolves.toBeNull();
    await expect(
      platform.cacheStore?.set('k', {
        jsonPayload: '{}',
        etag: 'W/"1"',
        tags: ['t1'],
        createdAt: Date.now(),
        ttlMs: 1000,
      }),
    ).resolves.toBeUndefined();
    await expect(platform.cacheStore?.delete('k')).resolves.toBeUndefined();
    await expect(platform.cacheStore?.deleteByPrefix?.('loader:')).resolves.toBeUndefined();
    await expect(platform.cacheStore?.invalidateTags(['t1'])).resolves.toBeUndefined();
    await expect(platform.purgeCdnTags?.(['t1'])).resolves.toBeUndefined();
    expect(() => platform.waitUntil?.(Promise.resolve())).not.toThrow();

    const cdnHeaders = platform.formatCdnHeaders?.({
      sMaxAgeSeconds: 60,
      swrSeconds: 30,
      tags: ['articles', 'home'],
    });
    expect(cdnHeaders).toEqual({
      'Vercel-CDN-Cache-Control': 'public, s-maxage=60, stale-while-revalidate=30',
      'Vercel-Cache-Tag': 'articles, home',
    });

    expect(
      platform.formatCdnHeaders?.({
        sMaxAgeSeconds: 60,
        swrSeconds: 0,
        tags: [],
      }),
    ).toEqual({
      'Vercel-CDN-Cache-Control': 'public, s-maxage=60',
    });

    expect(
      platform.formatCdnHeaders?.({
        sMaxAgeSeconds: 60,
        tags: [],
      }),
    ).toEqual({
      'Vercel-CDN-Cache-Control': 'public, s-maxage=60',
    });
  });

  it('extracts canonical prefix tags for colon-containing loaderId values', async () => {
    const cacheSetSpy = vi.fn(
      async (_key: string, _entry: unknown, _opts?: { ttl?: number; tags?: string[] }) => {},
    );
    const expireTagSpy = vi.fn(async (_tags: string | string[]) => {});

    const platform = createVercelPlatformAdapter({
      vercelFunctions: {
        getCache: () => ({
          get: async () => null,
          set: cacheSetSpy,
          delete: async () => {},
          expireTag: expireTagSpy,
        }),
      },
    });

    await platform.cacheStore?.set('ns:posts:{"id":"1"}', {
      jsonPayload: '{"ok":true}',
      etag: 'W/"1"',
      tags: ['post:1'],
      createdAt: Date.now(),
      ttlMs: 10_000,
    });

    expect(cacheSetSpy).toHaveBeenCalledWith(
      'ns:posts:{"id":"1"}',
      expect.any(Object),
      expect.objectContaining({
        tags: expect.arrayContaining(['post:1', '__rk_prefix:ns:posts:']),
      }),
    );

    await platform.cacheStore?.deleteByPrefix?.('ns:posts:');
    expect(expireTagSpy).toHaveBeenCalledWith(['__rk_prefix:ns:posts:']);
  });
});
