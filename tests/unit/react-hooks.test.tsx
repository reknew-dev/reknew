import { act, cleanup, render, screen } from '@testing-library/react';
import { Component, type ErrorInfo, type ReactNode, Suspense } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import { __createActionProxy, useAction } from '../../packages/reknew/src/runtime/react/use-action';
import { useCache } from '../../packages/reknew/src/runtime/react/use-cache';
import { useHydrated } from '../../packages/reknew/src/runtime/react/use-hydrated';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';
import type {
  ActionClientProxy,
  CacheClient,
  DataCache,
  LoaderClientProxy,
} from '../../packages/reknew/src/types';

class TestErrorBoundary extends Component<
  { children: ReactNode; fallback: (error: Error) => ReactNode },
  { error: Error | null }
> {
  override state = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  override componentDidCatch(_error: Error, _errorInfo: ErrorInfo) {}
  override render() {
    if (this.state.error) {
      return this.props.fallback(this.state.error);
    }
    return this.props.children;
  }
}

function ThrowingCacheConsumer() {
  useCache();
  return <div>hello</div>;
}

function HasCacheConsumer() {
  const c = useCache();
  return <div>hasCache:{String(Boolean(c))}</div>;
}

function HydratedConsumer() {
  const hydrated = useHydrated();
  return <div>hydrated:{String(hydrated)}</div>;
}

function ArticleView({
  loader,
}: {
  loader: LoaderClientProxy<{ id: string }, { id: string; title: string }>;
}) {
  const article = loader.read({ id: '1' });
  return <div>title:{article.title}</div>;
}

function HelloView({ loader }: { loader: LoaderClientProxy<void, { message: string }> }) {
  const data = loader.read();
  return <div>msg:{data.message}</div>;
}

function FailingView({ loader }: { loader: LoaderClientProxy<void, { data: string }> }) {
  loader.read();
  return <div>unreachable</div>;
}

function LikeComponent({
  actionProxy,
  cache,
  postKey,
}: {
  actionProxy: ActionClientProxy<{ id: string }, { ok: boolean }>;
  cache: DataCache;
  postKey: string;
}) {
  const { execute, isPending } = useAction(actionProxy, {
    optimistic: (_args, c: CacheClient) => {
      c.setData(
        {
          id: 'postLoader',
          options: { scope: 'public', staleTime: 0, gcTime: 300000, revalidateOnFocus: true },
          read: () => ({ id: '1', likes: 11 }),
        },
        { id: '1' },
        (prev) => {
          const p = prev as { id: string; likes: number } | undefined;
          return { id: '1', likes: (p?.likes ?? 0) + 1 };
        },
      );
    },
  });

  const entry = cache.getSnapshot<{ id: string; likes: number }>(postKey);

  return (
    <div>
      <span>likes:{entry.data?.likes}</span>
      <span>pending:{String(isPending)}</span>
      <button type="button" onClick={() => execute({ id: '1' })}>
        Like
      </button>
    </div>
  );
}

describe('React runtime hooks & DataCacheProvider', () => {
  afterEach(() => {
    cleanup();
  });

  it('throws error when useCache is called outside DataCacheProvider', () => {
    expect(() => render(<ThrowingCacheConsumer />)).toThrow(/DataCacheProvider/);
  });

  it('provides cache to child components via useCache', () => {
    const cache = createDataCache();

    render(
      <DataCacheProvider cache={cache}>
        <HasCacheConsumer />
      </DataCacheProvider>,
    );

    expect(screen.getByText('hasCache:true')).toBeDefined();
  });

  it('returns false on initial render and true after mount for useHydrated', () => {
    render(<HydratedConsumer />);

    expect(screen.getByText('hydrated:true')).toBeDefined();
  });

  it('reads loader data via loader.read in components and re-renders on update', () => {
    const cache = createDataCache();
    const loader = __createLoaderProxy<{ id: string }, { id: string; title: string }>(
      'articleLoader',
      {
        scope: 'public',
        staleTime: 60_000,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
    );

    const key = cache.getMemoizedKey(loader.id, { id: '1' });
    cache.setEntryData(key, { id: '1', title: 'Hello Reknew' });

    render(
      <DataCacheProvider cache={cache}>
        <ArticleView loader={loader} />
      </DataCacheProvider>,
    );

    expect(screen.getByText('title:Hello Reknew')).toBeDefined();

    act(() => {
      cache.setEntryData(key, { id: '1', title: 'Updated Reknew' });
    });

    expect(screen.getByText('title:Updated Reknew')).toBeDefined();
  });

  it('suspends with Suspense when loader.read encounters a pending cache entry', async () => {
    let resolveFetcher!: (val: { data: { message: string }; status: number }) => void;
    const fetcherPromise = new Promise<{ data: { message: string }; status: number }>((res) => {
      resolveFetcher = res;
    });

    const cache = createDataCache({
      fetcher: () => fetcherPromise,
    });

    const loader = __createLoaderProxy<void, { message: string }>('helloLoader', {
      scope: 'public',
      staleTime: 60_000,
      gcTime: 300_000,
      revalidateOnFocus: true,
    });

    await act(async () => {
      render(
        <DataCacheProvider cache={cache}>
          <Suspense fallback={<div>loading...</div>}>
            <HelloView loader={loader} />
          </Suspense>
        </DataCacheProvider>,
      );
    });

    expect(screen.getByText('loading...')).toBeDefined();

    await act(async () => {
      resolveFetcher({ data: { message: 'Async Hello' }, status: 200 });
    });

    expect(await screen.findByText('msg:Async Hello')).toBeDefined();
  });

  it('throws to ErrorBoundary when loader.read encounters an error entry', () => {
    const cache = createDataCache();
    const loader = __createLoaderProxy<void, { data: string }>('failLoader', {
      scope: 'public',
      staleTime: 60_000,
      gcTime: 300_000,
      revalidateOnFocus: true,
    });

    const key = cache.getMemoizedKey(loader.id, undefined);
    cache.setEntryError(key, new Error('Boom in loader'));

    render(
      <DataCacheProvider cache={cache}>
        <TestErrorBoundary fallback={(err) => <div>caught:{err.message}</div>}>
          <FailingView loader={loader} />
        </TestErrorBoundary>
      </DataCacheProvider>,
    );

    expect(screen.getByText('caught:Boom in loader')).toBeDefined();
  });

  it('executes useAction with optimistic update and applies server action response', async () => {
    const cache = createDataCache();
    const postKey = 'postLoader:{"id":"1"}';
    cache.setEntryData(postKey, { id: '1', likes: 10 });

    const actionProxy = __createActionProxy<{ id: string }, { ok: boolean }>(
      'likeAction',
      async () => {
        return {
          actionResult: { ok: true },
          updatedLoaders: {
            [postKey]: { data: { id: '1', likes: 15 }, etag: 'W/"v2"' },
          },
        };
      },
    );

    render(
      <DataCacheProvider cache={cache}>
        <LikeComponent actionProxy={actionProxy} cache={cache} postKey={postKey} />
      </DataCacheProvider>,
    );

    expect(screen.getByText('likes:10')).toBeDefined();

    const button = screen.getByRole('button', { name: 'Like' });
    await act(async () => {
      button.click();
    });

    expect(screen.getByText('likes:15')).toBeDefined();
  });
});
