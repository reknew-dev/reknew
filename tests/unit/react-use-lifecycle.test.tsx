import { act, cleanup, render, screen } from '@testing-library/react';
import { Suspense, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';

const lifecyclePostLoader = __createLoaderProxy<{ id: string }, { id: string; title: string }>(
  'postLoader_async_test',
  { scope: 'public', staleTime: 30000, gcTime: 300000 },
);

function PostConsumer({ id }: { id: string }) {
  const data = lifecyclePostLoader.read({ id });
  return <div data-testid="post-title">{data.title}</div>;
}

const probeLoader = __createLoaderProxy<{ page: number }, { ok: boolean }>(
  'probeLoader_inline_args',
  { scope: 'public', staleTime: 60000, gcTime: 300000 },
);

let inlineRenderCount = 0;
function InlineConsumer() {
  const [, setTick] = useState(0);
  inlineRenderCount += 1;
  const data = probeLoader.read({ page: 1 });
  return (
    <div>
      <button type="button" data-testid="rerender-btn" onClick={() => setTick((t) => t + 1)}>
        re-render
      </button>
      <span data-testid="data-status">{String(data.ok)}</span>
    </div>
  );
}

describe('React 19 use() lifecycle and useLoaderData integrity', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('suspends and resumes without triggering conditional use() console error', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let resolveFetcher!: (val: {
      status: number;
      data: { id: string; title: string };
      etag: string;
      tags: string[];
      serverRemainingTtlMs: number;
    }) => void;
    const fetcherPromise = new Promise<{
      status: number;
      data: { id: string; title: string };
      etag: string;
      tags: string[];
      serverRemainingTtlMs: number;
    }>((res) => {
      resolveFetcher = res;
    });

    const cache = createDataCache({
      fetcher: () => fetcherPromise,
    });

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <Suspense fallback={<div data-testid="suspense-fallback">Loading async...</div>}>
            <PostConsumer id="1" />
          </Suspense>
        </DataCacheProvider>,
      );
    });

    expect(screen.getByTestId('suspense-fallback').textContent).toBe('Loading async...');

    await act(async () => {
      resolveFetcher({
        status: 200,
        data: { id: '1', title: 'Async Post Title' },
        etag: 'W/"123"',
        tags: ['post'],
        serverRemainingTtlMs: 30000,
      });
    });

    expect(screen.getByTestId('post-title').textContent).toBe('Async Post Title');

    const conditionalUseErrors = consoleErrorSpy.mock.calls.filter((call) =>
      call.some((arg) => String(arg).includes('called use() to suspend in a previous render')),
    );

    expect(conditionalUseErrors).toHaveLength(0);
  });

  it('attaches React 19 Thenable properties (status, value, reason) to in-flight promises', async () => {
    let resolveFetcher!: (val: {
      status: number;
      data: { id: string };
      etag: string;
      tags: string[];
      serverRemainingTtlMs: number;
    }) => void;
    const fetcherPromise = new Promise<{
      status: number;
      data: { id: string };
      etag: string;
      tags: string[];
      serverRemainingTtlMs: number;
    }>((res) => {
      resolveFetcher = res;
    });

    const cache = createDataCache({
      fetcher: () => fetcherPromise,
    });

    const testLoader = __createLoaderProxy<{ id: string }, { id: string }>('test_loader_thenable', {
      scope: 'public',
      staleTime: 30000,
      gcTime: 300000,
    });

    const promise = cache.getOrCreatePromise(
      testLoader,
      { id: '42' },
      'test_loader_thenable:{"id":"42"}',
    ) as Promise<{
      id: string;
    }> & {
      status?: string;
      value?: unknown;
      reason?: unknown;
    };

    expect(promise.status).toBe('pending');

    resolveFetcher({
      status: 200,
      data: { id: '42' },
      etag: 'W/"42"',
      tags: ['tag-42'],
      serverRemainingTtlMs: 30000,
    });

    const result = await promise;
    expect(result).toEqual({ id: '42' });
    expect(promise.status).toBe('fulfilled');
    expect(promise.value).toEqual({ id: '42' });
  });

  it('does not infinitely re-run effects when inline args object is passed', async () => {
    let fetchCount = 0;
    const cache = createDataCache({
      fetcher: async () => {
        fetchCount += 1;
        return {
          status: 200,
          data: { ok: true },
          etag: 'W/"ok"',
          serverRemainingTtlMs: 60000,
        };
      },
    });

    inlineRenderCount = 0;

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <Suspense fallback={<div>Loading probe...</div>}>
            <InlineConsumer />
          </Suspense>
        </DataCacheProvider>,
      );
    });

    expect(screen.getByTestId('data-status').textContent).toBe('true');
    expect(fetchCount).toBe(1);

    await act(async () => {
      screen.getByTestId('rerender-btn').click();
    });

    expect(inlineRenderCount).toBeGreaterThanOrEqual(2);
    expect(fetchCount).toBe(1);
  });
});
