import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import { Link, RouterRoot, useRouter } from '../../packages/reknew/src/runtime/react/router';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';
import type { AnyServerLoader, RouteManifest } from '../../packages/reknew/src/types';

interface ItemData {
  id: string;
  name: string;
}

const delayedItemLoader = __createLoaderProxy<{ id: string }, ItemData>('delayed_item_loader', {
  scope: 'public',
  staleTime: 60000,
  gcTime: 300000,
});

function DelayedItemView({ id }: { id: string }) {
  const item = delayedItemLoader.read({ id });
  return <div data-testid={`item-${item.id}`}>{item.name}</div>;
}

function NavigationControls() {
  const { pathname, isNavigating } = useRouter();
  return (
    <nav data-testid="nav-controls">
      <span data-testid="active-path">{pathname}</span>
      <span data-testid="nav-status">{isNavigating ? 'navigating' : 'idle'}</span>
      <Link to="/item/alpha">Alpha</Link>
      <Link to="/item/slow">Slow</Link>
      <Link to="/item/fast">Fast</Link>
    </nav>
  );
}

const timingManifest: RouteManifest = {
  routes: [
    {
      id: 'alpha-route',
      pattern: '^/item/alpha$',
      component: () => <DelayedItemView id="alpha" />,
      loaders: [delayedItemLoader as unknown as AnyServerLoader],
    },
    {
      id: 'slow-route',
      pattern: '^/item/slow$',
      component: () => <DelayedItemView id="slow" />,
      loaders: [delayedItemLoader as unknown as AnyServerLoader],
    },
    {
      id: 'fast-route',
      pattern: '^/item/fast$',
      component: () => <DelayedItemView id="fast" />,
      loaders: [delayedItemLoader as unknown as AnyServerLoader],
    },
  ],
  match: (pathname: string) => {
    if (pathname === '/item/alpha') {
      return {
        id: 'alpha-route',
        pattern: '^/item/alpha$',
        params: { id: 'alpha' },
        component: () => <DelayedItemView id="alpha" />,
        loaders: [delayedItemLoader as unknown as AnyServerLoader],
      };
    }
    if (pathname === '/item/slow') {
      return {
        id: 'slow-route',
        pattern: '^/item/slow$',
        params: { id: 'slow' },
        component: () => <DelayedItemView id="slow" />,
        loaders: [delayedItemLoader as unknown as AnyServerLoader],
      };
    }
    if (pathname === '/item/fast') {
      return {
        id: 'fast-route',
        pattern: '^/item/fast$',
        params: { id: 'fast' },
        component: () => <DelayedItemView id="fast" />,
        loaders: [delayedItemLoader as unknown as AnyServerLoader],
      };
    }
    return null;
  },
};

describe('Real macrotask timing and concurrent Suspense navigation', () => {
  afterEach(() => {
    cleanup();
  });

  it('suspends and resumes correctly with real 25ms timer resolution outside discrete events', async () => {
    const cache = createDataCache({
      fetcher: async (_loaderId, rawArgs) => {
        const { id } = rawArgs as { id: string };
        await new Promise((resolve) => setTimeout(resolve, 75));
        return {
          status: 200,
          data: { id, name: `Item ${id.toUpperCase()}` },
          etag: `W/"tag-${id}"`,
          serverRemainingTtlMs: 60000,
        };
      },
    });

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <Suspense fallback={<div data-testid="suspense-fallback">Pending...</div>}>
            <DelayedItemView id="alpha" />
          </Suspense>
        </DataCacheProvider>,
      );
    });

    expect(screen.getByTestId('suspense-fallback').textContent).toBe('Pending...');

    const resolvedItem = await screen.findByTestId('item-alpha');
    expect(resolvedItem.textContent).toBe('Item ALPHA');
  });

  it('handles sequential soft navigation with macrotask delay outside discrete priority', async () => {
    const cache = createDataCache({
      fetcher: async (_loaderId, rawArgs) => {
        const { id } = rawArgs as { id: string };
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          status: 200,
          data: { id, name: `Item ${id.toUpperCase()}` },
          etag: `W/"tag-${id}"`,
          serverRemainingTtlMs: 60000,
        };
      },
    });

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot
            manifest={timingManifest}
            initialPath="/item/alpha"
            loadingComponent={() => <div data-testid="route-loading">Loading route...</div>}
          >
            <NavigationControls />
          </RouterRoot>
        </DataCacheProvider>,
      );
    });

    const itemAlpha = await screen.findByTestId('item-alpha');
    expect(itemAlpha.textContent).toBe('Item ALPHA');
    expect(screen.getByTestId('active-path').textContent).toBe('/item/alpha');

    await new Promise((resolve) => setTimeout(resolve, 10));

    await act(async () => {
      fireEvent.click(screen.getByText('Fast'));
    });

    expect(screen.getByTestId('active-path').textContent).toBe('/item/fast');

    const itemFast = await screen.findByTestId('item-fast');
    expect(itemFast.textContent).toBe('Item FAST');
  });

  it('resolves concurrent race cleanly when fast route supersedes in-flight slow route', async () => {
    const delays: Record<string, number> = {
      alpha: 10,
      slow: 60,
      fast: 15,
    };

    const cache = createDataCache({
      fetcher: async (_loaderId, rawArgs) => {
        const { id } = rawArgs as { id: string };
        const delay = delays[id] ?? 20;
        await new Promise((resolve) => setTimeout(resolve, delay));
        return {
          status: 200,
          data: { id, name: `Resolved ${id.toUpperCase()}` },
          etag: `W/"tag-${id}"`,
          serverRemainingTtlMs: 60000,
        };
      },
    });

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot
            manifest={timingManifest}
            initialPath="/item/alpha"
            loadingComponent={() => <div data-testid="route-loading">Loading route...</div>}
          >
            <NavigationControls />
          </RouterRoot>
        </DataCacheProvider>,
      );
    });

    const initialAlpha = await screen.findByTestId('item-alpha');
    expect(initialAlpha.textContent).toBe('Resolved ALPHA');

    await act(async () => {
      fireEvent.click(screen.getByText('Slow'));
    });

    expect(screen.getByTestId('active-path').textContent).toBe('/item/slow');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      fireEvent.click(screen.getByText('Fast'));
    });

    expect(screen.getByTestId('active-path').textContent).toBe('/item/fast');

    const fastItem = await screen.findByTestId('item-fast');
    expect(fastItem.textContent).toBe('Resolved FAST');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(screen.getByTestId('item-fast').textContent).toBe('Resolved FAST');
    expect(screen.queryByTestId('item-slow')).toBeNull();
  });

  it('renders cached route immediately in 0ms without route loading flash', async () => {
    const cache = createDataCache();
    cache.setData(delayedItemLoader, { id: 'alpha' }, () => ({
      id: 'alpha',
      name: 'Cached ALPHA',
    }));
    cache.setData(delayedItemLoader, { id: 'fast' }, () => ({
      id: 'fast',
      name: 'Cached FAST',
    }));

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot
          manifest={timingManifest}
          initialPath="/item/alpha"
          loadingComponent={() => <div data-testid="route-loading">Loading route...</div>}
        >
          <NavigationControls />
        </RouterRoot>
      </DataCacheProvider>,
    );

    expect(screen.getByTestId('item-alpha').textContent).toBe('Cached ALPHA');
    expect(screen.queryByTestId('route-loading')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText('Fast'));
    });

    expect(screen.getByTestId('item-fast').textContent).toBe('Cached FAST');
    expect(screen.queryByTestId('route-loading')).toBeNull();
  });

  it('resumes uncommitted Suspense mount via React.use() without act() and without conditional-use warnings', async () => {
    const cache = createDataCache({
      fetcher: async (_loaderId, args) => {
        await new Promise((r) => setTimeout(r, 20));
        return {
          status: 200,
          data: { id: (args as { id: string }).id, name: 'Resumed Without Act' },
        };
      },
    });

    const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      root.render(
        <DataCacheProvider cache={cache}>
          <Suspense fallback={<div data-testid="no-act-fallback">Loading...</div>}>
            <DelayedItemView id="no-act" />
          </Suspense>
        </DataCacheProvider>,
      );

      await new Promise((r) => setTimeout(r, 450));
      expect(cache.getSnapshot('delayed_item_loader:{"id":"no-act"}').status).toBe('resolved');
      expect(errorSpy.mock.calls).toEqual([]);
      expect(container.textContent).toContain('Resumed Without Act');
      const conditionalUseCalls = errorSpy.mock.calls.filter((call) =>
        call.some((arg) => String(arg).includes('use(') || String(arg).includes('Hooks')),
      );
      expect(conditionalUseCalls).toHaveLength(0);
    } finally {
      root.unmount();
      container.remove();
      errorSpy.mockRestore();
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });
});
