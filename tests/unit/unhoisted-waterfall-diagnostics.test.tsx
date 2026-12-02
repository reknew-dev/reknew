import { act, cleanup, render, screen } from '@testing-library/react';
import React, { Suspense, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import { RouterRoot, useRouter } from '../../packages/reknew/src/runtime/react/router';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';
import { formatDebugLog } from '../../packages/reknew/src/server/debug-logger';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';
import type {
  AnyServerLoader,
  DebugLogEvent,
  RouteManifest,
} from '../../packages/reknew/src/types';

const categoriesLoader = __createLoaderProxy<void, string[]>('categoriesLoader', {
  scope: 'public',
  staleTime: 60000,
});

const itemDetailLoader = __createLoaderProxy<{ itemId: string }, { id: string; name: string }>(
  'itemDetailLoader',
  {
    scope: 'private',
    staleTime: 60000,
  },
);

function CatalogPage() {
  const [selectedId] = useState('item-99');
  const detail = itemDetailLoader.read({ itemId: selectedId });
  return (
    <div>
      <div data-testid="detail">{detail.name}</div>
    </div>
  );
}

function Navigator() {
  const { navigate } = useRouter();
  return (
    <button type="button" onClick={() => navigate('/catalog')}>
      Go to Catalog
    </button>
  );
}

const postHeaderLoader = serverLoader(
  async (args: { id: string }) => {
    return { id: args.id, title: `Post Header ${args.id}` };
  },
  { id: 'postHeaderLoader', scope: 'public', staleTime: 300000 },
);

const dynamicCommentsLoader = serverLoader(
  async (args: { postId: string; sort: string }) => {
    return [{ id: 'c1', text: `Comment for ${args.postId} sorted by ${args.sort}` }];
  },
  { id: 'dynamicCommentsLoader', scope: 'private' },
);

function PostPage() {
  const comments = dynamicCommentsLoader.read({ postId: '100', sort: 'latest' });
  return (
    <div>
      <div data-testid="comment-count">{comments.length} comments</div>
    </div>
  );
}

const navTestProductListLoader = __createLoaderProxy<void, string[]>('productListLoader', {
  scope: 'public',
  staleTime: 60000,
});

const navTestCartLoader = __createLoaderProxy<void, { items: string[] }>('cartLoader', {
  scope: 'private',
  staleTime: 5000,
});

function NavTestHomePage() {
  const products = navTestProductListLoader.read();
  const { navigate } = useRouter();
  return (
    <div>
      <div data-testid="products">{products.join(', ')}</div>
      <button type="button" onClick={() => navigate('/cart')}>
        Go to Cart
      </button>
    </div>
  );
}

function NavTestCartPage() {
  const cart = navTestCartLoader.read();
  return <div data-testid="cart">{cart.items.length} items</div>;
}

describe('Unhoisted Dynamic Loader Waterfall Diagnostics', () => {
  const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
  const originalDev = env?.DEV;

  beforeEach(() => {
    if (env) {
      env.DEV = true;
    }
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', '/');
    }
  });

  afterEach(() => {
    cleanup();
    if (env) {
      env.DEV = originalDev;
    }
    vi.restoreAllMocks();
  });

  it('tags only dynamic unhoisted loader with [waterfall: unhoisted] during CSR route navigation', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetchSpy);

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'catalog',
          pattern: '/catalog',
          component: CatalogPage,
          chunks: ['catalog.js'],
          loaders: [categoriesLoader as unknown as AnyServerLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/catalog') {
          return {
            id: 'catalog',
            pattern: '/catalog',
            params: {},
            chunks: ['catalog.js'],
            loaders: [categoriesLoader as unknown as AnyServerLoader],
            component: () => (
              <React.Suspense fallback={<div data-testid="loading">Loading...</div>}>
                <CatalogPage />
              </React.Suspense>
            ),
          };
        }
        return null;
      },
    };

    const cache = createDataCache({
      fetcher: async (loaderId, args) => {
        return {
          status: 200,
          data:
            loaderId === 'categoriesLoader'
              ? ['Electronics', 'Books']
              : {
                  id: (args as { itemId: string }).itemId,
                  name: `Product ${(args as { itemId: string }).itemId}`,
                },
          etag: 'W/"etag"',
          serverRemainingTtlMs: 60000,
        };
      },
    });

    cache.setEntryData('categoriesLoader:{}', ['Electronics', 'Books'], {
      scope: 'public',
      staleTime: 60000,
      etag: 'W/"cat-etag"',
    });

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/">
            <Navigator />
          </RouterRoot>
        </DataCacheProvider>,
      );
    });

    await act(async () => {
      screen.getByText('Go to Catalog').click();
    });

    const detailEl = await screen.findByTestId('detail');
    expect(detailEl.textContent).toBe('Product item-99');

    expect(fetchSpy).toHaveBeenCalled();
    const debugCall = fetchSpy.mock.calls.find((call) => call[0] === '/_reknew/debug');
    expect(debugCall).toBeDefined();

    const payload = JSON.parse(debugCall?.[1]?.body as string) as DebugLogEvent;
    expect(payload.kind).toBe('client');
    if (payload.kind === 'client') {
      expect(payload.type).toBe('CSR');
      expect(payload.path).toBe('/catalog');
      expect(payload.loaders).toBeDefined();
      expect(payload.loaders?.length).toBeGreaterThanOrEqual(2);

      const catEntry = payload.loaders?.find((l) => l.name === 'categoriesLoader');
      const detailEntry = payload.loaders?.find((l) => l.name === 'itemDetailLoader');

      expect(catEntry).toBeDefined();
      expect(catEntry?.waterfall).toBeUndefined();

      expect(detailEntry).toBeDefined();
      expect(detailEntry?.waterfall).toBe('unhoisted');

      const formatted = formatDebugLog(payload);
      expect(formatted).toContain('categoriesLoader');
      expect(formatted).not.toContain('categoriesLoader() | HIT (0.0ms) | [waterfall: unhoisted]');
      expect(formatted).toContain('itemDetailLoader({"itemId":"item-99"})');
      expect(formatted).toContain('[waterfall: unhoisted]');
    }
  });

  it('tags dynamic unhoisted loader with [waterfall: unhoisted] during SSR streaming render', async () => {
    const manifest: RouteManifest = {
      routes: [
        {
          id: 'post',
          pattern: '/posts/:id',
          component: PostPage,
          loaders: [postHeaderLoader],
        },
      ],
      match(pathname: string) {
        const match = pathname.match(/^\/posts\/([^/]+)$/);
        if (match?.[1]) {
          return {
            id: 'post',
            pattern: '/posts/:id',
            params: { id: match[1] },
            loaders: [postHeaderLoader],
            component: () => (
              <React.Suspense fallback={<div>Loading comments...</div>}>
                <PostPage />
              </React.Suspense>
            ),
          };
        }
        return null;
      },
    };

    const emittedLogs: DebugLogEvent[] = [];
    const request = new Request('http://localhost:3000/posts/100');

    const response = await handleSsr(request, {
      manifest,
      onLog: (event) => emittedLogs.push(event),
    });

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('comment-count');

    const ssrEvent = emittedLogs.find((e) => e.kind === 'ssr');
    expect(ssrEvent).toBeDefined();

    if (ssrEvent && ssrEvent.kind === 'ssr') {
      expect(ssrEvent.loaders).toBeDefined();
      expect(ssrEvent.loaders?.length).toBeGreaterThanOrEqual(2);

      const headerLoader = ssrEvent.loaders?.find((l) => l.name === 'postHeaderLoader');
      const commentsLoader = ssrEvent.loaders?.find((l) => l.name === 'dynamicCommentsLoader');

      expect(headerLoader).toBeDefined();
      expect(headerLoader?.waterfall).toBeUndefined();

      expect(commentsLoader).toBeDefined();
      expect(commentsLoader?.waterfall).toBe('unhoisted');

      const formatted = formatDebugLog(ssrEvent);
      expect(formatted).toContain('postHeaderLoader');
      expect(formatted).toContain('dynamicCommentsLoader({"postId":"100","sort":"latest"})');
      expect(formatted).toContain('[waterfall: unhoisted]');
    }
  });

  it('does not report unmounted previous route loaders as unhoisted waterfall on CSR navigation', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetchSpy);

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'home',
          pattern: '/',
          component: NavTestHomePage,
          loaders: [navTestProductListLoader as unknown as AnyServerLoader],
        },
        {
          id: 'cart',
          pattern: '/cart',
          component: NavTestCartPage,
          loaders: [navTestCartLoader as unknown as AnyServerLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '/',
            params: {},
            chunks: ['home.js'],
            loaders: [navTestProductListLoader as unknown as AnyServerLoader],
            component: () => (
              <React.Suspense fallback={<div>Loading Home...</div>}>
                <NavTestHomePage />
              </React.Suspense>
            ),
          };
        }
        if (pathname === '/cart') {
          return {
            id: 'cart',
            pattern: '/cart',
            params: {},
            chunks: ['cart.js'],
            loaders: [navTestCartLoader as unknown as AnyServerLoader],
            component: () => (
              <React.Suspense fallback={<div>Loading Cart...</div>}>
                <NavTestCartPage />
              </React.Suspense>
            ),
          };
        }
        return null;
      },
    };

    const cache = createDataCache({
      fetcher: async (loaderId) => {
        return {
          status: 200,
          data: loaderId === 'productListLoader' ? ['Keyboard', 'Mouse'] : { items: ['Keyboard'] },
          etag: 'W/"etag"',
          serverRemainingTtlMs: 60000,
        };
      },
    });

    cache.setEntryData('productListLoader:{}', ['Keyboard', 'Mouse'], {
      scope: 'public',
      staleTime: 60000,
    });
    cache.setEntryData(
      'cartLoader:{}',
      { items: ['Keyboard'] },
      {
        scope: 'private',
        staleTime: 5000,
      },
    );

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/" />
        </DataCacheProvider>,
      );
    });

    expect(screen.getByTestId('products').textContent).toBe('Keyboard, Mouse');

    fetchSpy.mockClear();

    await act(async () => {
      screen.getByText('Go to Cart').click();
    });

    const cartEl = await screen.findByTestId('cart');
    expect(cartEl.textContent).toBe('1 items');

    const debugCall = fetchSpy.mock.calls.find((call) => {
      if (call[0] === '/_reknew/debug') {
        const payload = JSON.parse(call[1]?.body as string);
        return payload.path === '/cart';
      }
      return false;
    });

    expect(debugCall).toBeDefined();
    const event = JSON.parse(debugCall?.[1]?.body as string);
    expect(event.type).toBe('CSR');
    expect(event.path).toBe('/cart');
    const loaderNames = (event.loaders || []).map((l: { name: string }) => l.name);
    expect(loaderNames).toContain('cartLoader');
    expect(loaderNames).not.toContain('productListLoader');
  });

  it('records async Suspense unhoisted loader in DYNAMIC streaming SSR telemetry after stream completes', async () => {
    const logs: DebugLogEvent[] = [];
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/async-suspense-unhoisted') {
          return {
            id: 'async_suspense_unhoisted',
            pattern: '^/async-suspense-unhoisted$',
            params: {},
            component: AsyncSuspenseUnhoistedPage,
            loaders: [asyncHoistedGateLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('http://localhost/async-suspense-unhoisted'), {
      manifest,
      debug: true,
      onLog: (event) => logs.push(event),
    });

    expect(res.status).toBe(200);
    await res.text();

    const ssrEvent = logs.find((e) => e.kind === 'ssr');
    expect(ssrEvent).toBeDefined();
    if (ssrEvent && ssrEvent.kind === 'ssr') {
      const unhoistedEntry = ssrEvent.loaders?.find(
        (l) => l.name === 'asyncSuspenseUnhoistedLoader',
      );
      expect(unhoistedEntry).toBeDefined();
      expect(unhoistedEntry?.waterfall).toBe('unhoisted');
    }
  });

  it('records unhoisted public loaders in ssrEvent.loaders with waterfall: unhoisted', async () => {
    const logs: DebugLogEvent[] = [];
    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/unhoisted-public-telemetry') {
          return {
            id: 'unhoisted-public-telemetry',
            pattern: '/unhoisted-public-telemetry',
            params: {},
            component: UnhoistedPublicTelemetryPage,
            loaders: [],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('http://localhost/unhoisted-public-telemetry'), {
      manifest,
      debug: true,
      onLog: (event) => logs.push(event),
    });

    expect(res.status).toBe(200);
    await res.text();

    const ssrEvent = logs.find((e) => e.kind === 'ssr');
    expect(ssrEvent).toBeDefined();
    if (ssrEvent && ssrEvent.kind === 'ssr') {
      const unhoistedPub = ssrEvent.loaders?.find(
        (l) => l.name === 'unhoistedPublicTelemetryLoader',
      );
      expect(unhoistedPub).toBeDefined();
      expect(unhoistedPub?.scope).toBe('public');
      expect(unhoistedPub?.waterfall).toBe('unhoisted');
    }
  });

  it('does not flag preloadLoaders entries as unhoisted waterfalls during CSR navigation', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('ok'));
    vi.stubGlobal('fetch', fetchSpy);

    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        const m = pathname.match(/^\/preload-items\/([^/]+)$/);
        if (m?.[1]) {
          return {
            id: 'preload-item',
            pattern: '/preload-items/:id',
            params: { id: m[1] },
            component: PreloadDeclaredRouteView,
            loaders: [],
            preloadLoaders: ({ params }) => [
              {
                loader: preloadDeclaredLoader as unknown as AnyServerLoader,
                args: { key: `p_${params.id}` },
              },
            ],
          };
        }
        return null;
      },
    };

    const cache = createDataCache({
      fetcher: async (_loaderId, args) => {
        const key = (args as { key: string }).key;
        return {
          status: 200,
          data: { val: `loaded_${key}` },
          etag: 'W/"preload-etag"',
        };
      },
    });

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/">
            <PreloadNavigator />
          </RouterRoot>
        </DataCacheProvider>,
      );
    });

    await act(async () => {
      screen.getByText('Go to Preload Item').click();
    });

    const el = await screen.findByTestId('preload-val');
    expect(el.textContent).toBe('loaded_p_42');

    const debugCall = fetchSpy.mock.calls.find((call) => call[0] === '/_reknew/debug');
    expect(debugCall).toBeDefined();
    const payload = JSON.parse(debugCall?.[1]?.body as string) as DebugLogEvent;
    expect(payload.kind).toBe('client');
    if (payload.kind === 'client') {
      const preloadEntry = payload.loaders?.find((l) => l.name === 'preloadDeclaredLoader');
      expect(preloadEntry).toBeDefined();
      expect(preloadEntry?.waterfall).toBeUndefined();
    }
  });
});

const unhoistedPublicTelemetryLoader = serverLoader(async () => ({ pub: 'telemetry-ok' }), {
  id: 'unhoistedPublicTelemetryLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

function UnhoistedPublicTelemetryPage() {
  const data = unhoistedPublicTelemetryLoader.read({});
  return <div>{data.pub}</div>;
}

const asyncHoistedGateLoader = serverLoader(async () => ({ ready: true }), {
  id: 'asyncHoistedGateLoader',
  scope: 'private',
});

const asyncSuspenseUnhoistedLoader = serverLoader(
  async () => {
    await new Promise((r) => setTimeout(r, 60));
    return { delayed: 'ok' };
  },
  {
    id: 'asyncSuspenseUnhoistedLoader',
    scope: 'private',
  },
);

function AsyncSuspenseChild() {
  const data = asyncSuspenseUnhoistedLoader.read({});
  return <div>{data.delayed}</div>;
}

function AsyncSuspenseUnhoistedPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <AsyncSuspenseChild />
    </Suspense>
  );
}

const preloadDeclaredLoader = __createLoaderProxy<{ key: string }, { val: string }>(
  'preloadDeclaredLoader',
  {
    scope: 'private',
    staleTime: 60000,
  },
);

function PreloadDeclaredPage() {
  const data = preloadDeclaredLoader.read({ key: 'p_42' });
  return <div data-testid="preload-val">{data.val}</div>;
}

function PreloadDeclaredRouteView() {
  return (
    <Suspense fallback={<div>Loading preload...</div>}>
      <PreloadDeclaredPage />
    </Suspense>
  );
}

function PreloadNavigator() {
  const { navigate } = useRouter();
  return (
    <button type="button" onClick={() => navigate('/preload-items/42')}>
      Go to Preload Item
    </button>
  );
}
