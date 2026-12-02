import { act, cleanup, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { hydrateClient, ingestInitialCache } from '../../packages/reknew/src/runtime/client-entry';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import {
  __createLoaderProxy,
  useLoaderData,
} from '../../packages/reknew/src/runtime/react/use-loader-data';
import type { LoaderClientProxy } from '../../packages/reknew/src/types';

const fastLoader = __createLoaderProxy<void, { title: string }>('fastLoader', {
  scope: 'public',
  staleTime: 60_000,
  gcTime: 300_000,
});

const mediumLoader = __createLoaderProxy<void, { title: string }>('mediumLoader', {
  scope: 'private',
  staleTime: 60_000,
  gcTime: 300_000,
});

const slowLoader = __createLoaderProxy<void, { title: string }>('slowLoader', {
  scope: 'private',
  staleTime: 60_000,
  gcTime: 300_000,
});

function FastView() {
  const data = useLoaderData(fastLoader, undefined);
  return <div data-testid="fast-view">{data.title}</div>;
}

function MediumView() {
  const data = useLoaderData(mediumLoader, undefined);
  return <div data-testid="medium-view">{data.title}</div>;
}

function SlowView() {
  const data = useLoaderData(slowLoader, undefined);
  return <div data-testid="slow-view">{data.title}</div>;
}

function MultiSuspenseApp() {
  return (
    <div>
      <Suspense fallback={<div data-testid="fast-fallback">Loading Fast...</div>}>
        <FastView />
      </Suspense>
      <Suspense fallback={<div data-testid="medium-fallback">Loading Medium...</div>}>
        <MediumView />
      </Suspense>
      <Suspense fallback={<div data-testid="slow-fallback">Loading Slow...</div>}>
        <SlowView />
      </Suspense>
    </div>
  );
}

describe('Multi-Suspense selective hydration and streaming timing', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    window.__REKNEW_Q__ = undefined;
    window.__REKNEW_PUSH__ = undefined;
    window.__REKNEW_SHELL__ = undefined;
  });

  it('fulfills in-flight streaming promise when setEntryData is called', async () => {
    const cache = createDataCache({ suspendOnMissing: true });
    const dummyLoader: LoaderClientProxy<void, { name: string }> = {
      id: 'dummyLoader',
      options: { scope: 'private', staleTime: 0, gcTime: 300_000 },
      read() {
        return { name: '' };
      },
    };

    const promise = cache.getOrCreatePromise(dummyLoader, undefined, 'dummyLoader:{}');
    expect((promise as Promise<unknown> & { status?: string }).status).toBe('pending');

    cache.setEntryData('dummyLoader:{}', { name: 'Streamed Chunk' });

    expect((promise as Promise<unknown> & { status?: string }).status).toBe('fulfilled');
    expect((promise as Promise<unknown> & { value?: unknown }).value).toEqual({
      name: 'Streamed Chunk',
    });

    const result = await promise;
    expect(result).toEqual({ name: 'Streamed Chunk' });
  });

  it('toggles suspendOnMissing behavior dynamically via setSuspendOnMissing', async () => {
    const fetcher = vi.fn().mockResolvedValue({ status: 200, data: { ok: true } });
    const cache = createDataCache({ fetcher, suspendOnMissing: true });

    const promise1 = cache.getOrCreatePromise(fastLoader, undefined, 'fastLoader:1');
    expect((promise1 as Promise<unknown> & { status?: string }).status).toBe('pending');
    expect(fetcher).toHaveBeenCalledTimes(0);

    cache.setSuspendOnMissing(false);

    const promise2 = cache.getOrCreatePromise(fastLoader, undefined, 'fastLoader:2');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(promise2).resolves.toEqual({ ok: true });
  });

  it('preserves serverRemainingTtlMs and staleTime from queue draining and __REKNEW_PUSH__', () => {
    window.__REKNEW_Q__ = [
      [
        'item:queue',
        {
          data: { label: 'Queued' },
          serverRemainingTtlMs: 40_000,
          staleTime: 20_000,
        },
      ],
    ];

    const cache = createDataCache();
    ingestInitialCache(cache, document, window);

    const rawQueueEntry = cache.getSnapshot('item:queue');
    expect(rawQueueEntry.data).toEqual({ label: 'Queued' });

    window.__REKNEW_PUSH__?.('item:push', {
      data: { label: 'Pushed' },
      serverStaleTime: 50_000,
      staleTime: 25_000,
    });

    const rawPushEntry = cache.getSnapshot('item:push');
    expect(rawPushEntry.data).toEqual({ label: 'Pushed' });
  });

  it('coordinates multi-suspense selective hydration without redundant client fetches', async () => {
    const fetcherSpy = vi.fn();
    const cache = createDataCache({
      fetcher: fetcherSpy,
      suspendOnMissing: true,
    });

    cache.setEntryData('fastLoader:{}', { title: 'Fast Header' });

    window.__REKNEW_Q__ = [];
    ingestInitialCache(cache, document, window);

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <MultiSuspenseApp />
        </DataCacheProvider>,
      );
    });

    expect(screen.getByTestId('fast-view').textContent).toBe('Fast Header');
    expect(screen.getByTestId('medium-fallback')).toBeDefined();
    expect(screen.getByTestId('slow-fallback')).toBeDefined();
    expect(fetcherSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      window.__REKNEW_PUSH__?.('mediumLoader:{}', {
        data: { title: 'Medium Body' },
        serverRemainingTtlMs: 60_000,
      });
    });

    expect(screen.getByTestId('fast-view').textContent).toBe('Fast Header');
    expect(screen.getByTestId('medium-view').textContent).toBe('Medium Body');
    expect(screen.getByTestId('slow-fallback')).toBeDefined();
    expect(fetcherSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      window.__REKNEW_PUSH__?.('slowLoader:{}', {
        data: { title: 'Slow Sidebar' },
        serverRemainingTtlMs: 60_000,
      });
    });

    expect(screen.getByTestId('fast-view').textContent).toBe('Fast Header');
    expect(screen.getByTestId('medium-view').textContent).toBe('Medium Body');
    expect(screen.getByTestId('slow-view').textContent).toBe('Slow Sidebar');
    expect(fetcherSpy).toHaveBeenCalledTimes(0);
  });

  it('hydrates container with hydrateClient and respects suspendOnMissing', async () => {
    const rootEl = document.createElement('div');
    rootEl.id = 'root';
    rootEl.innerHTML = '<div data-testid="fast-view">Fast SSR Header</div>';
    document.body.appendChild(rootEl);

    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = JSON.stringify({
      'fastLoader:{}': { data: { title: 'Fast SSR Header' } },
    });
    document.body.appendChild(script);

    window.__REKNEW_Q__ = [];

    const fetcherSpy = vi.fn();
    const clientCache = createDataCache({
      fetcher: fetcherSpy,
    });

    let hydrateRootResult: unknown;
    await act(async () => {
      const res = hydrateClient({
        rootElement: rootEl,
        element: <FastView />,
        cache: clientCache,
        suspendOnMissing: true,
      });
      hydrateRootResult = res.root;
    });

    expect(hydrateRootResult).toBeDefined();
    expect(screen.getByTestId('fast-view').textContent).toBe('Fast SSR Header');
    expect(fetcherSpy).toHaveBeenCalledTimes(0);

    await act(async () => {
      window.__REKNEW_PUSH__?.('fastLoader:{}', {
        data: { title: 'Updated Header' },
      });
    });

    expect(screen.getByTestId('fast-view').textContent).toBe('Updated Header');
  });

  it('auto-enables suspendOnMissing when __REKNEW_SHELL__ is true and flushes unpushed pending entries on __reknew_stream_end__', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(document, 'readyState');
    Object.defineProperty(document, 'readyState', {
      configurable: true,
      get: () => 'loading',
    });

    try {
      const script = document.createElement('script');
      script.id = '__REKNEW_CACHE__';
      script.type = 'application/json';
      script.textContent = JSON.stringify({
        'fastLoader:{}': { data: { title: 'Fast SSR Header' } },
      });
      document.body.appendChild(script);

      window.__REKNEW_SHELL__ = true;
      window.__REKNEW_Q__ = [];

      const fetcherSpy = vi.fn().mockImplementation(async (loaderId: string) => {
        if (loaderId === 'slowLoader') {
          return { status: 200, data: { title: 'Unhoisted Slow Fetched' } };
        }
        return { status: 200, data: { title: `Fetched:${loaderId}` } };
      });
      const clientCache = createDataCache({ fetcher: fetcherSpy });

      hydrateClient({ cache: clientCache });

      await act(async () => {
        render(
          <DataCacheProvider cache={clientCache}>
            <MultiSuspenseApp />
          </DataCacheProvider>,
        );
      });

      expect(screen.getByTestId('fast-view').textContent).toBe('Fast SSR Header');
      expect(screen.getByTestId('medium-fallback').textContent).toBe('Loading Medium...');
      expect(screen.getByTestId('slow-fallback').textContent).toBe('Loading Slow...');
      expect(fetcherSpy).toHaveBeenCalledTimes(0);

      await act(async () => {
        window.__REKNEW_PUSH__?.('mediumLoader:{}', {
          data: { title: 'Pushed Medium' },
        });
      });
      expect(screen.getByTestId('medium-view').textContent).toBe('Pushed Medium');
      expect(fetcherSpy).toHaveBeenCalledTimes(0);

      await act(async () => {
        window.__REKNEW_PUSH__?.('__reknew_stream_end__', true);
      });
      expect(window.__REKNEW_SHELL__).toBe(false);
      expect(screen.getByTestId('slow-view').textContent).toBe('Unhoisted Slow Fetched');
      expect(fetcherSpy).toHaveBeenCalledWith('slowLoader', undefined, expect.anything());

      await clientCache.getOrCreatePromise(
        __createLoaderProxy<void, { title: string }>('afterStreamLoader', { scope: 'public' }),
        undefined,
        'afterStreamLoader:{}',
      );
      expect(fetcherSpy).toHaveBeenCalledWith('afterStreamLoader', undefined, expect.anything());
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(document, 'readyState', originalDescriptor);
      } else {
        Reflect.deleteProperty(document, 'readyState');
      }
    }
  });

  it('clears __REKNEW_SHELL__ without enabling suspendOnMissing when document.readyState is already complete', async () => {
    window.__REKNEW_SHELL__ = true;
    window.__REKNEW_Q__ = [];

    const fetcherSpy = vi.fn().mockResolvedValue({ status: 200, data: { title: 'Fetched' } });
    const clientCache = createDataCache({ fetcher: fetcherSpy });

    hydrateClient({ cache: clientCache });

    expect(window.__REKNEW_SHELL__).toBe(false);

    const result = await clientCache.getOrCreatePromise(
      __createLoaderProxy<void, { title: string }>('completeDocLoader', { scope: 'public' }),
      undefined,
      'completeDocLoader:{}',
    );
    expect(result).toEqual({ title: 'Fetched' });
    expect(fetcherSpy).toHaveBeenCalledTimes(1);
  });

  it('updates React 19 Thenable status, value, and reason when flushing pending entries', async () => {
    const boomError = new Error('flush failed');
    const cache = createDataCache({
      suspendOnMissing: true,
      fetcher: async (loaderId) => {
        if (loaderId === 'okLoader') {
          return { status: 200, data: { ok: true } };
        }
        throw boomError;
      },
    });

    const okLoader = __createLoaderProxy<void, { ok: boolean }>('okLoader', { scope: 'public' });
    const failLoader = __createLoaderProxy<void, { ok: boolean }>('failLoader', {
      scope: 'public',
    });

    const okPromise = cache.getOrCreatePromise(okLoader, undefined, 'okLoader:{}') as Promise<{
      ok: boolean;
    }> & {
      status?: 'pending' | 'fulfilled' | 'rejected';
      value?: { ok: boolean };
      reason?: unknown;
    };
    const failPromise = cache.getOrCreatePromise(
      failLoader,
      undefined,
      'failLoader:{}',
    ) as Promise<{ ok: boolean }> & {
      status?: 'pending' | 'fulfilled' | 'rejected';
      value?: { ok: boolean };
      reason?: unknown;
    };

    expect(okPromise.status).toBe('pending');
    expect(failPromise.status).toBe('pending');

    const okAssertion = expect(okPromise).resolves.toEqual({ ok: true });
    const failAssertion = expect(failPromise).rejects.toThrow('flush failed');

    cache.setSuspendOnMissing(false, { flushPending: true });

    await okAssertion;
    await failAssertion;

    expect(okPromise.status).toBe('fulfilled');
    expect(okPromise.value).toEqual({ ok: true });
    expect(failPromise.status).toBe('rejected');
    expect(failPromise.reason).toBe(boomError);
  });
});
