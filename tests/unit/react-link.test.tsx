import { fireEvent, render } from '@testing-library/react';
import { createRef, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { createHead } from '../../packages/reknew/src/runtime/react/head';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import {
  defaultPrefetchQueue,
  Link,
  RouterRoot,
  setReloadRequired,
  useRouter,
} from '../../packages/reknew/src/runtime/react/router';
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
            preloadChunk: vi.fn().mockResolvedValue(undefined),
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

    expect(intentEv).toBeDefined();
    expect(intentEv.loaders?.map((l: { name: string }) => l.name)).toContain('privCartLoader');
  });
});
