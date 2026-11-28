import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { createTag, serverLoader } from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { RouteManifest } from '../../packages/reknew/src/types';

const BannersTag = createTag(() => 'banners');
const ProductsListTag = createTag(() => 'products-list');
const CatalogTechTag = createTag(() => 'catalog-tech');

let shortCalls = 0;
let longCalls = 0;
let pprPublicCalls = 0;
let pprPrivateCalls = 0;

const shortLoader = serverLoader(
  async () => {
    shortCalls++;
    return { banner: 'Promo 300s' };
  },
  {
    id: 'shortLoader',
    scope: 'public',
    serverStaleTime: 300_000,
    staleTime: 60_000,
    cacheTag: () => [BannersTag()],
  },
);

const longLoader = serverLoader(
  async () => {
    longCalls++;
    return { products: ['p1', 'p2'] };
  },
  {
    id: 'longLoader',
    scope: 'public',
    serverStaleTime: 500_000,
    staleTime: 120_000,
    cacheTag: () => [ProductsListTag()],
  },
);

function MultiLoaderPage() {
  const shortData = shortLoader.read({});
  const longData = longLoader.read({});
  return (
    <div>
      <div id="banner">{shortData.banner}</div>
      <ul id="products">
        {longData.products.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  );
}

const pprPublicLoader = serverLoader(
  async () => {
    pprPublicCalls++;
    return { catalog: 'Tech' };
  },
  {
    id: 'pprPublicLoader',
    scope: 'public',
    serverStaleTime: 500_000,
    staleTime: 60_000,
    cacheTag: () => [CatalogTechTag()],
  },
);

const pprPrivateLoader = serverLoader(
  async () => {
    pprPrivateCalls++;
    return { user: 'Alice' };
  },
  {
    id: 'pprPrivateLoader',
    scope: 'private',
    staleTime: 10_000,
  },
);

function PprUserView() {
  const user = pprPrivateLoader.read({});
  return <div id="user">User: {user.user}</div>;
}

function PprMixedPage() {
  const pub = pprPublicLoader.read({});
  return (
    <div>
      <span>Catalog: {pub.catalog}</span>
      <React.Suspense fallback={<div>Loading user...</div>}>
        <PprUserView />
      </React.Suspense>
    </div>
  );
}

describe('SSR per-loader public cache reuse and remaining TTL', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    shortCalls = 0;
    longCalls = 0;
    pprPublicCalls = 0;
    pprPrivateCalls = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses valid public loader from memoryCache and computes min remaining TTL on partial expiration', async () => {
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'multiLoaderRoute',
          pattern: '/multi',
          component: MultiLoaderPage as React.ComponentType<Record<string, unknown>>,
          loaders: [shortLoader, longLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/multi') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/multi'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res1.status).toBe(200);
    expect(shortCalls).toBe(1);
    expect(longCalls).toBe(1);

    const sMaxAge1 = res1.headers.get('Cache-Control');
    expect(sMaxAge1).toContain('s-maxage=300');

    const cachedShortEntry = await memoryCache.get('shortLoader:{}');
    expect(cachedShortEntry).not.toBeNull();
    const cachedLongEntry = await memoryCache.get('longLoader:{}');
    expect(cachedLongEntry).not.toBeNull();

    vi.setSystemTime(Date.now() + 400_000);

    const res2 = await handleSsr(new Request('https://example.com/multi'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res2.status).toBe(200);
    expect(shortCalls).toBe(2);
    expect(longCalls).toBe(1);

    const sMaxAge2 = res2.headers.get('Cache-Control');
    expect(sMaxAge2).toContain('s-maxage=100');

    const html2 = await res2.text();
    expect(html2).toContain('Promo 300s');
    expect(html2).toContain('p1');
    expect(html2).toContain('p2');
  });

  it('reuses valid public loader in mixed route static shell generation and sets shell TTL to remaining TTL', async () => {
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'pprRoute',
          pattern: '/hybrid',
          component: PprMixedPage as React.ComponentType<Record<string, unknown>>,
          loaders: [pprPublicLoader, pprPrivateLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/hybrid') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/hybrid'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res1.status).toBe(200);
    expect(res1.headers.get('X-Reknew-Shell')).toBe('1');
    expect(pprPublicCalls).toBe(1);
    expect(pprPrivateCalls).toBe(1);

    const shell1 = await memoryCache.get('shell:/hybrid');
    expect(shell1).not.toBeNull();
    expect(shell1?.ttlMs).toBe(500_000);

    await memoryCache.delete('shell:/hybrid');

    vi.setSystemTime(Date.now() + 200_000);

    const res2 = await handleSsr(new Request('https://example.com/hybrid'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res2.status).toBe(200);
    expect(res2.headers.get('X-Reknew-Shell')).toBe('1');
    expect(pprPublicCalls).toBe(1);
    expect(pprPrivateCalls).toBe(2);

    const shell2 = await memoryCache.get('shell:/hybrid');
    expect(shell2).not.toBeNull();
    expect(shell2?.ttlMs).toBeLessThanOrEqual(300_000);
    expect(shell2?.ttlMs).toBeGreaterThanOrEqual(299_000);
  });
});
