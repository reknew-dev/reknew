import { fireEvent, render } from '@testing-library/react';
import { createRef, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { loadedChunks } from '../../packages/reknew/src/runtime/react/client-telemetry';
import { createHead } from '../../packages/reknew/src/runtime/react/head';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import {
  defaultPrefetchQueue,
  Link,
  RouterRoot,
  setReloadRequired,
  useRouter,
} from '../../packages/reknew/src/runtime/react/router';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';
import type { AnyServerLoader, RouteManifest } from '../../packages/reknew/src/types';

function NavProbe({ onPath }: { onPath: (p: string) => void }) {
  const { pathname } = useRouter();
  useEffect(() => {
    onPath(pathname);
  }, [pathname, onPath]);
  return <div>Path: {pathname}</div>;
}

describe('<Link> component', () => {
  let mockIntersectionCallback: ((entries: Partial<IntersectionObserverEntry>[]) => void) | null =
    null;
  let observeSpy: ReturnType<typeof vi.fn>;
  let unobserveSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    loadedChunks.clear();
    setReloadRequired(false);
    defaultPrefetchQueue.clear();

    observeSpy = vi.fn();
    unobserveSpy = vi.fn();

    class MockIntersectionObserver {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
        mockIntersectionCallback = callback;
      }
      observe = observeSpy;
      unobserve = unobserveSpy;
      disconnect = vi.fn();
    }

    Object.defineProperty(window, 'IntersectionObserver', {
      writable: true,
      configurable: true,
      value: MockIntersectionObserver,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    mockIntersectionCallback = null;
  });

  it('renders anchor tag with href and passes ref directly without React.forwardRef', () => {
    const ref = createRef<HTMLAnchorElement>();
    const { container } = render(
      <RouterRoot initialPath="/">
        <Link ref={ref} to="/about" className="test-link">
          About
        </Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute('href')).toBe('/about');
    expect(anchor?.className).toBe('test-link');
    expect(ref.current).toBeInstanceOf(HTMLAnchorElement);
  });

  it('intercepts click and triggers router navigation', () => {
    let currentPath = '/';
    const onPath = (p: string) => {
      currentPath = p;
    };

    const { container } = render(
      <RouterRoot initialPath="/">
        <NavProbe onPath={onPath} />
        <Link to="/contact">Contact</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    if (anchor) {
      fireEvent.click(anchor);
    }

    expect(currentPath).toBe('/contact');
  });

  it('supports replace navigation', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');

    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/replace-test" replace>
          Replace
        </Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    if (anchor) {
      fireEvent.click(anchor);
    }

    expect(replaceStateSpy).toHaveBeenCalled();
    expect(pushStateSpy).not.toHaveBeenCalled();
  });

  it('bypasses router navigation when modifier keys are pressed', () => {
    const pushStateSpy = vi.spyOn(window.history, 'pushState');

    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/ctrl-click">Ctrl Click</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    if (anchor) {
      fireEvent.click(anchor, { metaKey: true });
    }
    expect(pushStateSpy).not.toHaveBeenCalled();
  });

  it('triggers hard reload via window.location.href when version skew is detected', () => {
    setReloadRequired(true);

    const locationMock = { href: 'http://localhost/' };
    Object.defineProperty(window, 'location', {
      writable: true,
      configurable: true,
      value: locationMock,
    });

    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/version-skew-target">Reload Target</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    if (anchor) {
      fireEvent.click(anchor);
    }

    expect(locationMock.href).toBe('/version-skew-target');
  });

  it('registers viewport intersection observer on mount and triggers prefetch on intersection', () => {
    const { container } = render(
      <RouterRoot initialPath="/">
        <Link to="/posts">Posts</Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    expect(observeSpy).toHaveBeenCalledWith(anchor);

    expect(mockIntersectionCallback).not.toBeNull();
    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }
  });

  it('skips viewport IntersectionObserver when prefetch="intent" and prefetches on mouseenter', async () => {
    const preloadChunk = vi.fn().mockResolvedValue(undefined);
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/intent-route') {
          return {
            id: 'intent',
            pattern: '^/intent-route$',
            params: {},
            component: () => <div>Intent</div>,
            preloadChunk,
          };
        }
        return null;
      },
    };

    const { container } = render(
      <RouterRoot manifest={manifest} initialPath="/">
        <Link to="/intent-route" prefetch="intent">
          Intent Link
        </Link>
      </RouterRoot>,
    );

    const anchor = container.querySelector('a');
    expect(observeSpy).not.toHaveBeenCalled();
    expect(preloadChunk).not.toHaveBeenCalled();

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }

    await Promise.resolve();
    expect(preloadChunk).toHaveBeenCalledTimes(1);
  });

  it('prefetches only public loaders on viewport and private loaders on hover in default "public" mode', async () => {
    const pubLoader = serverLoader(async () => ({ pub: 1 }), { scope: 'public' });
    const privLoader = serverLoader(async () => ({ priv: 2 }), { scope: 'private' });
    const preloadChunk = vi.fn().mockResolvedValue(undefined);

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/dashboard') {
          return {
            id: 'dashboard',
            pattern: '^/dashboard$',
            params: {},
            component: () => <div>Dashboard</div>,
            loaders: [
              pubLoader as unknown as AnyServerLoader,
              privLoader as unknown as AnyServerLoader,
            ],
            head: createHead(() => ({ preloadImages: ['/banner.jpg'] })),
            preloadChunk,
          };
        }
        return null;
      },
    };

    const cache = createDataCache();
    const prefetchSpy = vi.spyOn(cache, 'prefetch');

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/dashboard">Dashboard</Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }

    await Promise.resolve();
    expect(preloadChunk).toHaveBeenCalledTimes(1);
    expect(prefetchSpy).toHaveBeenCalledTimes(1);
    expect(prefetchSpy).toHaveBeenCalledWith(pubLoader, {});

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }

    await Promise.resolve();
    expect(prefetchSpy).toHaveBeenCalledWith(privLoader, {});
  });

  it('resolves loader arguments based on argsSource (literal, params, none) during prefetch', async () => {
    const postLoader = {
      id: 'loader_post_test_id',
      options: { scope: 'public' as const },
      argsSource: 'params' as const,
      paramKeyMap: { postId: 'id' },
    };

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/posts/42') {
          return {
            id: 'posts_[id]',
            pattern: '^/posts/([^/]+)$',
            params: { id: '42' },
            component: () => <div>Post 42</div>,
            loaders: [postLoader as unknown as AnyServerLoader],
            preloadChunk: vi.fn().mockResolvedValue(undefined),
          };
        }
        return null;
      },
    };

    const cache = createDataCache();
    const prefetchSpy = vi.spyOn(cache, 'prefetch');

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/posts/42">Post 42</Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }

    await Promise.resolve();
    expect(prefetchSpy).toHaveBeenCalledWith(postLoader, { postId: '42' });
  });

  it('parallelizes preloadChunk and cache.prefetch without blocking loader requests', async () => {
    let resolveChunk: () => void = () => {};
    const chunkPromise = new Promise<void>((resolve) => {
      resolveChunk = resolve;
    });
    const preloadChunk = vi.fn().mockImplementation(() => chunkPromise);
    const pubLoader = serverLoader(async () => ({ data: 'parallel' }), { scope: 'public' });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/parallel-route') {
          return {
            id: 'parallel_route',
            pattern: '^/parallel-route$',
            params: {},
            component: () => <div>Parallel Route</div>,
            loaders: [pubLoader as unknown as AnyServerLoader],
            preloadChunk,
          };
        }
        return null;
      },
    };

    const cache = createDataCache();
    const prefetchSpy = vi.spyOn(cache, 'prefetch');

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/parallel-route">Parallel</Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }

    expect(preloadChunk).toHaveBeenCalledTimes(1);
    expect(prefetchSpy).toHaveBeenCalledTimes(1);
    expect(prefetchSpy).toHaveBeenCalledWith(pubLoader, {});

    resolveChunk();
    await Promise.resolve();
  });

  it('skips viewport and intent prefetch when Link points to current active route', async () => {
    const preloadChunk = vi.fn().mockResolvedValue(undefined);
    const pubLoader = serverLoader(async () => ({ items: [] }), { scope: 'public' });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <div>Home</div>,
            loaders: [pubLoader as unknown as AnyServerLoader],
            preloadChunk,
          };
        }
        return null;
      },
    };

    const cache = createDataCache();
    const prefetchSpy = vi.spyOn(cache, 'prefetch');

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/">Home Link</Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    expect(observeSpy).not.toHaveBeenCalled();

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }
    await Promise.resolve();

    expect(preloadChunk).not.toHaveBeenCalled();
    expect(prefetchSpy).not.toHaveBeenCalled();
  });

  it('excludes skipped private loaders and awaits prefetched loaders in prefetch telemetry', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const pubLoader = serverLoader(async () => ({ name: 'product' }), {
      id: 'pubProductLoader',
      scope: 'public',
      staleTime: 60_000,
    });
    const privLoader = serverLoader(async () => ({ count: 1 }), {
      id: 'privCartLoader',
      scope: 'private',
      staleTime: 5_000,
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/cart') {
          return {
            id: 'cart',
            pattern: '^/cart$',
            params: {},
            component: () => <div>Cart</div>,
            loaders: [
              pubLoader as unknown as AnyServerLoader,
              privLoader as unknown as AnyServerLoader,
            ],
            preloadChunk: vi.fn().mockResolvedValue(undefined),
          };
        }
        return null;
      },
    };

    const cache = createDataCache();
    vi.spyOn(cache, 'prefetch').mockImplementation(async (loader) => {
      const l = loader as { scope?: string; id?: string };
      if (l.scope === 'public') {
        cache.setEntryData(
          cache.getMemoizedKey(l.id ?? '', {}),
          { name: 'product' },
          { staleTime: 60_000 },
        );
      }
    });

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/cart">Cart</Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }

    await new Promise((r) => setTimeout(r, 10));

    expect(fetchSpy).toHaveBeenCalled();
    const debugCall = fetchSpy.mock.calls.find((call) => call[0] === '/_reknew/debug');
    expect(debugCall).toBeDefined();
    const event = JSON.parse(debugCall?.[1]?.body as string);
    expect(event.type).toBe('Prefetch');
    expect(event.path).toBe('/cart');
    expect(event.loaders).toBeDefined();
    const loaderNames = event.loaders.map((l: { name: string }) => l.name);
    expect(loaderNames).toContain('pubProductLoader');
    expect(loaderNames).not.toContain('privCartLoader');
  });

  it('emits viewport and intent triggers and filters shared persistent layoutChunks in prefetch telemetry', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const preloadChunk = vi.fn().mockResolvedValue(undefined);
    const privLoader = serverLoader(async () => ({ items: [] }), {
      id: 'privCartLoader',
      scope: 'private',
      staleTime: 5_000,
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <div>Home</div>,
            chunks: ['RootLayout', 'HomePage'],
            layoutChunks: ['RootLayout'],
          };
        }
        if (pathname === '/cart') {
          return {
            id: 'cart',
            pattern: '^/cart$',
            params: {},
            component: () => <div>Cart</div>,
            chunks: ['RootLayout', 'CartPage'],
            layoutChunks: ['RootLayout'],
            loaders: [privLoader as unknown as AnyServerLoader],
            preloadChunk,
          };
        }
        return null;
      },
    };

    const cache = createDataCache();
    vi.spyOn(cache, 'prefetch').mockImplementation(async (loader) => {
      const l = loader as { id?: string };
      cache.setEntryData(cache.getMemoizedKey(l.id ?? '', {}), { items: [] }, { staleTime: 5_000 });
    });

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/cart">Cart</Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }
    await new Promise((r) => setTimeout(r, 15));

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }
    await new Promise((r) => setTimeout(r, 15));

    const events = fetchSpy.mock.calls
      .filter((call) => call[0] === '/_reknew/debug')
      .map((call) => JSON.parse(call[1]?.body as string));

    const viewportEv = events.find((e) => e.type === 'Prefetch' && e.trigger === 'viewport');
    const intentEv = events.find((e) => e.type === 'Prefetch' && e.trigger === 'intent');

    expect(viewportEv).toBeDefined();
    const viewportChunkNames = (viewportEv.chunks ?? []).flatMap(
      (g: { names: string[] }) => g.names,
    );
    expect(viewportChunkNames).toContain('CartPage');
    expect(viewportChunkNames).not.toContain('RootLayout');

    expect(preloadChunk).toHaveBeenCalledTimes(1);
    expect(intentEv).toBeDefined();
    expect(intentEv.chunks).toBeUndefined();
    expect(intentEv.loaders?.map((l: { name: string }) => l.name)).toContain('privCartLoader');
  });

  it('measures real fetch latency and MISS -> HIT -> SWR transitions in prefetch telemetry and re-prefetches after invalidation', async () => {
    let pubFetchCount = 0;
    let privateBatchCount = 0;
    const privateBatchRequests: Array<{
      loaders: Array<{ loaderId: string; args: unknown; etag?: string }>;
    }> = [];
    const debugEvents: Array<{
      kind: string;
      type: string;
      trigger?: string;
      path?: string;
      chunks?: Array<{ status: string; names: string[] }>;
      loaders?: Array<{ name: string; status: string; durationMs?: number }>;
    }> = [];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/_reknew/debug') {
        debugEvents.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(null, { status: 204 });
      }
      if (url.startsWith('/_reknew/loader/pubCatalogLoader')) {
        pubFetchCount += 1;
        return new Response(
          JSON.stringify({
            data: { items: ['k1'] },
            etag: 'W/"pub_v1"',
            tags: [],
            serverStaleTime: 60_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === '/_reknew/private-batch') {
        privateBatchCount += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          loaders: Array<{ loaderId: string; args: unknown; etag?: string }>;
        };
        privateBatchRequests.push(body);
        return new Response(
          JSON.stringify({
            userScope: 'u_test',
            notModified: [],
            updated: {
              'privCartLoader:{}': {
                data: { count: privateBatchCount },
                etag: `W/"cart_v${privateBatchCount}"`,
                tags: [],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const preloadChunk = vi.fn().mockResolvedValue(undefined);
    const pubCatalogLoader = serverLoader(async () => ({ items: ['k1'] }), {
      id: 'pubCatalogLoader',
      scope: 'public',
      staleTime: 60_000,
    });
    const privCartLoader = serverLoader(async () => ({ count: 1 }), {
      id: 'privCartLoader',
      scope: 'private',
      staleTime: 60_000,
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <div>Home</div>,
            chunks: ['RootLayout', 'HomePage'],
            layoutChunks: ['RootLayout'],
          };
        }
        if (pathname === '/cart') {
          return {
            id: 'cart',
            pattern: '^/cart$',
            params: {},
            component: () => <div>Cart</div>,
            chunks: ['RootLayout', 'CartPage'],
            layoutChunks: ['RootLayout'],
            loaders: [
              pubCatalogLoader as unknown as AnyServerLoader,
              privCartLoader as unknown as AnyServerLoader,
            ],
            preloadChunk,
          };
        }
        return null;
      },
    };

    const cache = createDataCache({ batchSchedulerOptions: { delayMs: 2 } });

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/cart">Cart</Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();

    if (mockIntersectionCallback && anchor) {
      mockIntersectionCallback([{ target: anchor, isIntersecting: true }]);
    }

    await vi.waitFor(() => {
      expect(debugEvents).toHaveLength(1);
    });

    expect(pubFetchCount).toBe(1);
    expect(preloadChunk).toHaveBeenCalledTimes(1);
    const viewportEv = debugEvents[0];
    expect(viewportEv?.trigger).toBe('viewport');
    expect(viewportEv?.chunks?.flatMap((g) => g.names)).toEqual(['CartPage']);
    expect(viewportEv?.loaders).toHaveLength(1);
    expect(viewportEv?.loaders?.[0]?.name).toBe('pubCatalogLoader');
    expect(viewportEv?.loaders?.[0]?.status).toBe('MISS');

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }

    await vi.waitFor(() => {
      expect(debugEvents).toHaveLength(2);
    });

    expect(privateBatchCount).toBe(1);
    expect(preloadChunk).toHaveBeenCalledTimes(1);
    const firstIntentEv = debugEvents[1];
    expect(firstIntentEv?.trigger).toBe('intent');
    expect(firstIntentEv?.chunks).toBeUndefined();
    expect(firstIntentEv?.loaders).toHaveLength(1);
    expect(firstIntentEv?.loaders?.[0]?.name).toBe('privCartLoader');
    expect(firstIntentEv?.loaders?.[0]?.status).toBe('MISS');
    expect(firstIntentEv?.loaders?.[0]?.durationMs).toBeGreaterThanOrEqual(0);

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }

    await vi.waitFor(() => {
      expect(debugEvents).toHaveLength(3);
    });

    expect(privateBatchCount).toBe(1);
    const secondIntentEv = debugEvents[2];
    expect(secondIntentEv?.trigger).toBe('intent');
    expect(secondIntentEv?.loaders?.[0]?.name).toBe('privCartLoader');
    expect(secondIntentEv?.loaders?.[0]?.status).toBe('HIT');
    expect(secondIntentEv?.loaders?.[0]?.durationMs).toBe(0);

    await cache.invalidate(privCartLoader, {});

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }

    await vi.waitFor(() => {
      expect(debugEvents).toHaveLength(4);
    });

    expect(privateBatchCount).toBe(2);
    expect(privateBatchRequests[1]?.loaders[0]?.etag).toBe('W/"cart_v1"');
    const thirdIntentEv = debugEvents[3];
    expect(thirdIntentEv?.trigger).toBe('intent');
    expect(thirdIntentEv?.loaders?.[0]?.name).toBe('privCartLoader');
    expect(thirdIntentEv?.loaders?.[0]?.status).toBe('SWR');
  });

  it('unobserves anchor after IntersectionObserver trigger and applies cooldown for staleTime: 0 hovers until invalidated', async () => {
    const unobserveSpy = vi.fn();
    let ioCallback:
      | ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void)
      | null = null;
    const MockIO = vi.fn(function (
      this: unknown,
      cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void,
    ) {
      ioCallback = cb;
      return {
        observe: vi.fn(),
        unobserve: unobserveSpy,
        disconnect: vi.fn(),
      };
    });
    vi.stubGlobal('IntersectionObserver', MockIO);

    let fetchCount = 0;
    const zeroStalePublicLoader = __createLoaderProxy<Record<string, never>, { ok: boolean }>(
      'zeroStaleCooldownLoader',
      {
        scope: 'public',
        staleTime: 0,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
    );
    const cache = createDataCache({
      fetcher: async () => {
        fetchCount += 1;
        return {
          status: 200,
          data: { ok: true },
          etag: `W/"z${fetchCount}"`,
          tags: [],
        };
      },
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {} as Record<string, string>,
            component: () => <div>Home</div>,
          };
        }
        if (pathname === '/zero-cooldown') {
          return {
            id: 'zero-cooldown',
            pattern: '^/zero-cooldown$',
            params: {},
            component: () => <div>Zero</div>,
            loaders: [zeroStalePublicLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/zero-cooldown" prefetch="all">
            Zero Cooldown
          </Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    const triggerIO = ioCallback as
      | ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void)
      | null;
    if (anchor && triggerIO) {
      triggerIO([{ target: anchor, isIntersecting: true }]);
    }
    await vi.waitFor(() => {
      expect(fetchCount).toBe(1);
      expect(cache.getEntry(zeroStalePublicLoader, {})?.status).toBe('resolved');
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(unobserveSpy).toHaveBeenCalledWith(anchor);

    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchCount).toBe(1);

    await cache.invalidate(zeroStalePublicLoader, {});
    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }
    await vi.waitFor(() => {
      expect(fetchCount).toBe(2);
    });
  });

  it('does not pollute loadedChunks on failed preloadChunk, isolates zero-stale cooldown per DataCache, and calls React 19 ref cleanup', async () => {
    loadedChunks.clear();
    defaultPrefetchQueue.clear();
    let preloadCalls = 0;
    let shouldFail = true;

    const retryManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/retry-chunk') {
          return {
            id: 'retry-chunk',
            pattern: '^/retry-chunk$',
            params: {},
            chunks: ['retry-chunk.js'],
            component: () => <div>Retry</div>,
            preloadChunk: async () => {
              preloadCalls += 1;
              if (shouldFail) {
                throw new Error('Network glitch');
              }
            },
          };
        }
        return null;
      },
    };

    const refCleanup = vi.fn();
    const refSpy = vi.fn(() => refCleanup);

    const { container, unmount } = render(
      <DataCacheProvider>
        <RouterRoot manifest={retryManifest} initialPath="/">
          <Link to="/retry-chunk" ref={refSpy}>
            Retry Chunk
          </Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(preloadCalls).toBe(1);
    expect(loadedChunks.has('retry-chunk.js')).toBe(false);

    shouldFail = false;
    defaultPrefetchQueue.clear();
    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }
    await vi.waitFor(() => {
      expect(preloadCalls).toBe(2);
      expect(loadedChunks.has('retry-chunk.js')).toBe(true);
    });

    unmount();
    expect(refCleanup).toHaveBeenCalledTimes(1);

    let isoFetchCount = 0;
    const zeroLoader = serverLoader(async () => ({ ok: true }), {
      id: 'isolatedCooldownZeroLoader',
      scope: 'public',
      staleTime: 0,
    });
    const makeCache = () =>
      createDataCache({
        fetcher: async () => {
          isoFetchCount += 1;
          return { status: 200, data: { ok: true } };
        },
      });
    const cache1 = makeCache();
    const cache2 = makeCache();

    const isoManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/iso-zero') {
          return {
            id: 'iso-zero',
            pattern: '^/iso-zero$',
            params: {},
            component: () => <div>Iso</div>,
            loaders: [zeroLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const r1 = render(
      <DataCacheProvider cache={cache1}>
        <RouterRoot manifest={isoManifest} initialPath="/">
          <Link to="/iso-zero" prefetch="intent">
            Iso 1
          </Link>
        </RouterRoot>
      </DataCacheProvider>,
    );
    const a1 = r1.container.querySelector('a');
    if (a1) {
      fireEvent.mouseEnter(a1);
    }
    await vi.waitFor(() => expect(isoFetchCount).toBe(1));
    r1.unmount();
    defaultPrefetchQueue.clear();

    const r2 = render(
      <DataCacheProvider cache={cache2}>
        <RouterRoot manifest={isoManifest} initialPath="/">
          <Link to="/iso-zero" prefetch="intent">
            Iso 2
          </Link>
        </RouterRoot>
      </DataCacheProvider>,
    );
    const a2 = r2.container.querySelector('a');
    if (a2) {
      fireEvent.mouseEnter(a2);
    }
    await vi.waitFor(() => expect(isoFetchCount).toBe(2));
    r2.unmount();
  });

  it('pools a single shared IntersectionObserver instance across multiple Link components', () => {
    const originalIo = window.IntersectionObserver;
    let ctorCalls = 0;
    const observed = new Set<Element>();
    const unobserved = new Set<Element>();

    class MockPooledObserver {
      constructor(_cb: IntersectionObserverCallback) {
        ctorCalls += 1;
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        unobserved.add(el);
      }
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
      root = null;
      rootMargin = '';
      thresholds = [];
    }

    window.IntersectionObserver = MockPooledObserver as unknown as typeof IntersectionObserver;
    try {
      const cache = createDataCache({
        fetcher: async () => ({ status: 200, data: { ok: true } }),
      });
      const manifest: RouteManifest = {
        routes: [],
        match: (pathname) => ({
          id: pathname,
          pattern: `^${pathname}$`,
          params: {},
          component: () => <div>{pathname}</div>,
        }),
      };

      const { unmount } = render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/">
            <Link to="/a">A</Link>
            <Link to="/b">B</Link>
            <Link to="/c">C</Link>
            <Link to="/d">D</Link>
            <Link to="/e">E</Link>
          </RouterRoot>
        </DataCacheProvider>,
      );

      expect(ctorCalls).toBe(1);
      expect(observed.size).toBe(5);

      unmount();
      expect(unobserved.size).toBe(5);
    } finally {
      window.IntersectionObserver = originalIo;
    }
  });

  it('re-prefetches stale or invalidated public loaders on hover under prefetch="public"', async () => {
    defaultPrefetchQueue.clear();
    let fetchCount = 0;
    const pubLoader = serverLoader(async () => ({ count: fetchCount }), {
      id: 'stalePublicHoverLoader',
      scope: 'public',
      staleTime: 60_000,
    });

    const cache = createDataCache({
      fetcher: async () => {
        fetchCount += 1;
        return { status: 200, data: { count: fetchCount }, staleTime: 60_000 };
      },
    });

    await cache.prefetch(pubLoader as unknown as AnyServerLoader, {});
    expect(fetchCount).toBe(1);

    cache.invalidate(pubLoader as unknown as AnyServerLoader, {});

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/stale-pub') {
          return {
            id: 'stale-pub',
            pattern: '^/stale-pub$',
            params: {},
            component: () => <div>Stale Pub</div>,
            loaders: [pubLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const { container, unmount } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/stale-pub" prefetch="public">
            Stale Pub
          </Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }

    await vi.waitFor(() => {
      expect(fetchCount).toBe(2);
    });
    unmount();
  });

  it('prefetches matched.preloadLoaders entries on Link intent hover', async () => {
    defaultPrefetchQueue.clear();
    const fetchedArgs: unknown[] = [];
    const computedLoader = serverLoader(async ({ key }: { key: string }) => ({ ok: true, key }), {
      id: 'linkComputedPreloadLoader',
      scope: 'public',
      staleTime: 60_000,
    });

    const cache = createDataCache({
      fetcher: async (_loaderId, args) => {
        fetchedArgs.push(args);
        return { status: 200, data: { ok: true, key: (args as { key: string }).key } };
      },
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {} as Record<string, string>,
            component: () => <div>Home</div>,
          };
        }
        if (pathname === '/computed/99') {
          return {
            id: 'computed',
            pattern: '^/computed/:id$',
            params: { id: '99' },
            component: () => <div>Computed 99</div>,
            loaders: [],
            preloadLoaders: ({ params }) => [
              { loader: computedLoader, args: { key: `prefix_${params.id}` } },
              { loader: computedLoader, args: { key: `prefix_${params.id}` } },
            ],
          };
        }
        return null;
      },
    };

    const { container, unmount } = render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={manifest} initialPath="/">
          <Link to="/computed/99" prefetch="intent">
            Computed 99
          </Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const anchor = container.querySelector('a');
    expect(anchor).not.toBeNull();
    if (anchor) {
      fireEvent.mouseEnter(anchor);
    }

    await vi.waitFor(() => {
      expect(fetchedArgs).toEqual([{ key: 'prefix_99' }]);
    });
    expect(cache.getData(computedLoader, { key: 'prefix_99' })).toEqual({
      ok: true,
      key: 'prefix_99',
    });
    unmount();
  });
});
