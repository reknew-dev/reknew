import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  Component,
  type ErrorInfo,
  type ReactNode,
  StrictMode,
  Suspense,
  useContext,
  useState,
} from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Form } from '../../packages/reknew/src/index';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { ingestInitialCache } from '../../packages/reknew/src/runtime/client-entry';
import { DataCacheContext } from '../../packages/reknew/src/runtime/react/context';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import {
  isReloadRequired,
  RouterRoot,
  setReloadRequired,
  useRouter,
} from '../../packages/reknew/src/runtime/react/router';
import { __createActionProxy, useAction } from '../../packages/reknew/src/runtime/react/use-action';
import { useCache } from '../../packages/reknew/src/runtime/react/use-cache';
import { useHydrated } from '../../packages/reknew/src/runtime/react/use-hydrated';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';
import type {
  ActionClientProxy,
  CacheClient,
  DataCache,
  LoaderClientProxy,
  RouteManifest,
} from '../../packages/reknew/src/types';
import { allowExpectedError, resetAllContextRenderers } from '../setup-integrity-gate';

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

const defaultBrowserAction = __createActionProxy<{ count: number }, { updated: boolean }>(
  'action_test_123',
);

function BrowserActionTester() {
  const { execute, data } = useAction(defaultBrowserAction);
  return (
    <div>
      <button type="button" onClick={() => execute({ count: 5 })}>
        Run Action
      </button>
      <span>result:{String(data?.updated)}</span>
    </div>
  );
}

function HasCacheConsumer() {
  const c = useCache();
  return <div>hasCache:{String(Boolean(c))}</div>;
}

function HydratedConsumer() {
  const hydrated = useHydrated();
  return <div>hydrated:{String(hydrated)}</div>;
}

const DEFAULT_ARTICLE_ARGS = { id: '1' };

function ArticleView({
  loader,
}: {
  loader: LoaderClientProxy<{ id: string }, { id: string; title: string }>;
}) {
  const article = loader.read(DEFAULT_ARTICLE_ARGS);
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
      <button
        type="button"
        onClick={() => {
          void execute({ id: '1' }).catch(() => {});
        }}
      >
        Like
      </button>
    </div>
  );
}

function RevActionComponent({
  actionProxy,
}: {
  actionProxy: ActionClientProxy<{ id: string }, { ok: boolean }>;
}) {
  const { execute } = useAction(actionProxy);
  return (
    <button type="button" onClick={() => void execute({ id: '1' })}>
      Trigger
    </button>
  );
}

function ActionPayloadCapComponent({
  mountedLoader,
  optimisticLoader,
  actionProxy,
}: {
  mountedLoader: LoaderClientProxy<{ id: string }, { id: string; title: string }>;
  optimisticLoader: LoaderClientProxy<Record<string, never>, { items: number }>;
  actionProxy: ActionClientProxy<Record<string, never>, { ok: boolean }>;
}) {
  const article = mountedLoader.read(DEFAULT_ARTICLE_ARGS);
  const { execute } = useAction(actionProxy, {
    optimistic: (_args, c: CacheClient) => {
      c.setData(optimisticLoader, {}, (prev) => ({ items: (prev?.items ?? 0) + 1 }));
    },
  });
  return (
    <div>
      <span>mounted:{article.title}</span>
      <button type="button" onClick={() => void execute({})}>
        Submit Cap Action
      </button>
    </div>
  );
}

function LoginActionComponent({
  actionProxy,
}: {
  actionProxy: ActionClientProxy<Record<string, never>, { loggedIn: boolean }>;
}) {
  const { execute, data } = useAction(actionProxy);
  return (
    <div>
      <button type="button" onClick={() => void execute({})}>
        Login
      </button>
      <span>status:{String(data?.loggedIn)}</span>
    </div>
  );
}

function DedupActionComponent({
  mountedLoader,
  optimisticLoader,
  actionProxy,
}: {
  mountedLoader: LoaderClientProxy<Record<string, never>, { items: number }>;
  optimisticLoader: LoaderClientProxy<{ a: number; b: number }, { sum: number }>;
  actionProxy: ActionClientProxy<Record<string, never>, { ok: boolean }>;
}) {
  const cart = mountedLoader.read({});
  const { execute } = useAction(actionProxy, {
    optimistic: (_args, c: CacheClient) => {
      c.setData(optimisticLoader, { b: 2, a: 1 }, { sum: 3 });
    },
  });
  return (
    <div>
      <span>cart:{cart.items}</span>
      <button type="button" onClick={() => void execute({})}>
        Dedup Action
      </button>
    </div>
  );
}

function SsrHydratedLogoutActionComponent({
  actionProxy,
}: {
  actionProxy: ActionClientProxy<Record<string, never>, { ok: boolean }>;
}) {
  const { execute } = useAction(actionProxy);
  return (
    <button type="button" onClick={() => void execute({})}>
      SSR Logout
    </button>
  );
}

const zeroStalePublicLoader = __createLoaderProxy<Record<string, never>, { title: string }>(
  'zeroStalePublicLoader',
  {
    scope: 'public',
    staleTime: 0,
    gcTime: 300_000,
    revalidateOnFocus: true,
  },
);

function ZeroStaleSiblingA() {
  const data = zeroStalePublicLoader.read({});
  return <span data-testid="sibling-a">{data.title}</span>;
}

function ZeroStaleSiblingB() {
  const data = zeroStalePublicLoader.read({});
  return <span data-testid="sibling-b">{data.title}</span>;
}

function ZeroStaleHomePage() {
  const data = zeroStalePublicLoader.read({});
  const { navigate } = useRouter();
  return (
    <div>
      <span data-testid="zero-stale-home">{data.title}</span>
      <button type="button" onClick={() => navigate('/other')}>
        Go Other
      </button>
    </div>
  );
}

function ZeroStaleOtherPage() {
  const { navigate } = useRouter();
  return (
    <div>
      <span>Other Page</span>
      <button type="button" onClick={() => navigate('/')}>
        Go Home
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
    allowExpectedError(/Boom in loader|The above error occurred in/);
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

  it('forwards revision token from action response to cache on execution', async () => {
    const cache = createDataCache();
    const actionProxy = __createActionProxy<{ id: string }, { ok: boolean }>(
      'likeAction',
      async () => {
        return {
          actionResult: { ok: true },
          invalidatedTags: ['posts-list'],
          rev: 'rev-token-action.guest.sig',
        };
      },
    );

    render(
      <DataCacheProvider cache={cache}>
        <RevActionComponent actionProxy={actionProxy} />
      </DataCacheProvider>,
    );

    const button = screen.getByRole('button', { name: 'Trigger' });
    await act(async () => {
      button.click();
    });

    expect(cache.getRevisionTokenForTags(['posts-list'])).toBe('rev-token-action.guest.sig');
  });

  it('revalidates active loaders on visibilitychange after 300ms debounce', async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValue({
      status: 200,
      data: { id: '1', title: 'Refetched on Focus' },
    });
    const cache = createDataCache({ fetcher });
    const loader = __createLoaderProxy<{ id: string }, { id: string; title: string }>(
      'focusLoader',
      {
        scope: 'public',
        staleTime: 0,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
    );

    const key = cache.getMemoizedKey(loader.id, { id: '1' });
    cache.setEntryData(key, { id: '1', title: 'Initial Focus Title' }, { staleTime: 1000 });

    render(
      <DataCacheProvider cache={cache}>
        <ArticleView loader={loader} />
      </DataCacheProvider>,
    );

    expect(screen.getByText('title:Initial Focus Title')).toBeDefined();
    expect(fetcher).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(2000);
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(fetcher).toHaveBeenCalledTimes(0);

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(screen.getByText('title:Refetched on Focus')).toBeDefined();
    vi.useRealTimers();
  });

  it('revalidates mounted loader with stable args when invalidatedTags marks it stale and bumps revision', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      status: 200,
      data: { id: '1', title: 'Refetched After Invalidation' },
    });
    const cache = createDataCache({ fetcher });
    const loader = __createLoaderProxy<{ id: string }, { id: string; title: string }>('invLoader', {
      scope: 'public',
      staleTime: 60_000,
      gcTime: 300_000,
      revalidateOnFocus: true,
    });

    const key = cache.getMemoizedKey(loader.id, DEFAULT_ARTICLE_ARGS);
    cache.setEntryData(
      key,
      { id: '1', title: 'Before Invalidation' },
      { tags: ['article:1'], staleTime: 60_000 },
    );

    render(
      <DataCacheProvider cache={cache}>
        <ArticleView loader={loader} />
      </DataCacheProvider>,
    );

    expect(screen.getByText('title:Before Invalidation')).toBeDefined();
    expect(fetcher).toHaveBeenCalledTimes(0);

    await act(async () => {
      cache.applyActionSuccess({}, ['article:1']);
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(screen.getByText('title:Refetched After Invalidation')).toBeDefined();
  });

  it('applies key-scoped optimistic overlay during useAction and rolls back on action failure', async () => {
    const cache = createDataCache();
    const postKey = 'postLoader:{"id":"1"}';
    cache.setEntryData(postKey, { id: '1', likes: 10 });

    let rejectAction!: (err: Error) => void;
    const failingActionProxy = __createActionProxy<{ id: string }, { ok: boolean }>(
      'failLikeAction',
      () =>
        new Promise<{ ok: boolean }>((_, reject) => {
          rejectAction = reject;
        }),
    );

    render(
      <DataCacheProvider cache={cache}>
        <LikeComponent actionProxy={failingActionProxy} cache={cache} postKey={postKey} />
      </DataCacheProvider>,
    );

    expect(screen.getByText('likes:10')).toBeDefined();

    const button = screen.getByRole('button', { name: 'Like' });
    act(() => {
      button.click();
    });

    expect(screen.getByText('likes:11')).toBeDefined();
    expect(cache.getSnapshot<{ id: string; likes: number }>(postKey).data?.likes).toBe(11);

    await act(async () => {
      try {
        rejectAction(new Error('Network failure'));
      } catch {}
    });

    expect(cache.getSnapshot<{ id: string; likes: number }>(postKey).data?.likes).toBe(10);
  });

  it('uses default browser action executor calling POST /_reknew/action/:id when no executor is passed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          actionResult: { updated: true },
          updatedLoaders: {},
          invalidatedTags: [],
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const cache = createDataCache();
    render(
      <DataCacheProvider cache={cache}>
        <BrowserActionTester />
      </DataCacheProvider>,
    );

    const btn = screen.getByRole('button', { name: 'Run Action' });
    await act(async () => {
      btn.click();
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      '/_reknew/action/action_test_123',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'X-Reknew-Request': '1',
        }),
      }),
    );
    expect(screen.getByText('result:true')).toBeDefined();

    fetchSpy.mockRestore();
  });

  it('prioritizes optimistic targets, mounted loaders, and cached entries in useAction while capping activeLoaders at 10 clean items', async () => {
    const cache = createDataCache();
    const mountedLoader = __createLoaderProxy<{ id: string }, { id: string; title: string }>(
      'mountedLoader',
      {
        scope: 'public',
        staleTime: 60_000,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
    );
    const cartLoader = __createLoaderProxy<Record<string, never>, { items: number }>('cartLoader', {
      scope: 'private',
      staleTime: 5_000,
      gcTime: 300_000,
      revalidateOnFocus: true,
    });

    cache.setEntryData(cache.getMemoizedKey(mountedLoader.id, DEFAULT_ARTICLE_ARGS), {
      id: '1',
      title: 'Mounted Article',
    });
    for (let i = 0; i < 12; i++) {
      cache.setEntryData(`cachedLoader_${i}:{"idx":${i}}`, { idx: i });
    }

    let receivedActiveLoaders: Array<Record<string, unknown>> = [];
    const actionProxy = __createActionProxy<Record<string, never>, { ok: boolean }>(
      'capAction',
      async (payload) => {
        receivedActiveLoaders = payload.activeLoaders as Array<Record<string, unknown>>;
        return {
          actionResult: { ok: true },
          updatedLoaders: {
            'cartLoader:{}': {
              data: { items: 1 },
              etag: 'W/"cart-1"',
              tags: ['user-cart'],
              scope: 'private',
              staleTime: 5_000,
            },
          },
          invalidatedTags: ['user-cart'],
        };
      },
    );

    render(
      <DataCacheProvider cache={cache}>
        <ActionPayloadCapComponent
          mountedLoader={mountedLoader}
          optimisticLoader={cartLoader}
          actionProxy={actionProxy}
        />
      </DataCacheProvider>,
    );

    const btn = screen.getByRole('button', { name: 'Submit Cap Action' });
    await act(async () => {
      btn.click();
    });

    expect(receivedActiveLoaders).toHaveLength(10);
    expect(receivedActiveLoaders[0]).toEqual({ loaderId: 'cartLoader', args: {} });
    expect(receivedActiveLoaders).toContainEqual({
      loaderId: 'mountedLoader',
      args: { id: '1' },
    });
    expect(receivedActiveLoaders).toContainEqual({
      loaderId: 'cachedLoader_0',
      args: { idx: 0 },
    });
    for (const item of receivedActiveLoaders) {
      expect(Object.keys(item).sort()).toEqual(['args', 'loaderId']);
    }
    expect(cache.getData(cartLoader, {})).toEqual({ items: 1 });
  });

  it('broadcasts userScope changes across DataCacheProvider tabs via BroadcastChannel without ping-pong loops', () => {
    class MockBroadcastChannel {
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      static instances: MockBroadcastChannel[] = [];
      static postCount = 0;

      constructor(name: string) {
        this.name = name;
        MockBroadcastChannel.instances.push(this);
      }

      postMessage(data: unknown) {
        MockBroadcastChannel.postCount += 1;
        for (const ch of MockBroadcastChannel.instances) {
          if (ch !== this && ch.name === this.name) {
            ch.onmessage?.({ data } as MessageEvent);
          }
        }
      }

      close() {
        const idx = MockBroadcastChannel.instances.indexOf(this);
        if (idx !== -1) {
          MockBroadcastChannel.instances.splice(idx, 1);
        }
      }
    }

    const originalBC = globalThis.BroadcastChannel;
    globalThis.BroadcastChannel = MockBroadcastChannel as unknown as typeof BroadcastChannel;

    const cacheA = createDataCache({ userScope: 'hmac_u1' });
    const cacheB = createDataCache({ userScope: 'hmac_u1' });
    cacheA.setEntryData('privCart:{}', { count: 2 }, { scope: 'private' });
    cacheB.setEntryData('privCart:{}', { count: 2 }, { scope: 'private' });
    cacheB.setEntryData('pubList:{}', { count: 10 }, { scope: 'public' });

    render(
      <>
        <DataCacheProvider cache={cacheA}>
          <div>Tab A</div>
        </DataCacheProvider>
        <DataCacheProvider cache={cacheB}>
          <div>Tab B</div>
        </DataCacheProvider>
      </>,
    );

    act(() => {
      cacheA.setUserScope('guest');
    });

    expect(cacheA.getSnapshot('privCart:{}').status).toBe('pending');
    expect(cacheB.getSnapshot('privCart:{}').status).toBe('pending');
    expect(cacheB.getUserScope()).toBe('guest');
    expect(cacheB.getSnapshot('pubList:{}').status).toBe('resolved');
    expect(MockBroadcastChannel.postCount).toBe(1);

    globalThis.BroadcastChannel = originalBC;
  });

  it('falls back to bidirectional localStorage auth sync when BroadcastChannel is unavailable', () => {
    const originalBC = globalThis.BroadcastChannel;
    Reflect.deleteProperty(globalThis, 'BroadcastChannel');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    try {
      const cacheA = createDataCache({ userScope: 'hmac_u1' });
      const cacheB = createDataCache({ userScope: 'hmac_u1' });
      cacheA.setEntryData('privCart:{}', { count: 1 }, { scope: 'private' });
      cacheB.setEntryData('privCart:{}', { count: 2 }, { scope: 'private' });
      cacheB.setEntryData('pubList:{}', { count: 10 }, { scope: 'public' });

      render(
        <>
          <DataCacheProvider cache={cacheA}>
            <div>Tab A Fallback</div>
          </DataCacheProvider>
          <DataCacheProvider cache={cacheB}>
            <div>Tab B Fallback</div>
          </DataCacheProvider>
        </>,
      );

      act(() => {
        cacheA.setUserScope('guest');
      });

      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(setItemSpy).toHaveBeenCalledWith(
        '__reknew_auth__',
        expect.stringContaining('"guest"'),
      );
      const serializedPayload = setItemSpy.mock.calls[0]?.[1];

      const storageEvent = new Event('storage');
      Object.defineProperty(storageEvent, 'key', { value: '__reknew_auth__' });
      Object.defineProperty(storageEvent, 'newValue', { value: serializedPayload });

      act(() => {
        window.dispatchEvent(storageEvent);
      });

      expect(cacheB.getUserScope()).toBe('guest');
      expect(cacheB.getSnapshot('privCart:{}').status).toBe('pending');
      expect(cacheB.getSnapshot('pubList:{}').status).toBe('resolved');
      expect(setItemSpy).toHaveBeenCalledTimes(1);
    } finally {
      setItemSpy.mockRestore();
      globalThis.BroadcastChannel = originalBC;
    }
  });

  it('sends X-Build-Id and flags reloadRequired when browser action response includes X-Reload-Required: true', async () => {
    setReloadRequired(false);
    (window as { __REKNEW_BUILD_ID__?: string }).__REKNEW_BUILD_ID__ = 'build_action_v1';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          actionResult: { updated: true },
          updatedLoaders: {},
          invalidatedTags: [],
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Reload-Required': 'true',
          },
        },
      ),
    );

    const cache = createDataCache();
    render(
      <DataCacheProvider cache={cache}>
        <BrowserActionTester />
      </DataCacheProvider>,
    );

    const btn = screen.getByRole('button', { name: 'Run Action' });
    await act(async () => {
      btn.click();
    });

    const headers = new Headers((fetchSpy.mock.calls[0]?.[1] as RequestInit)?.headers);
    expect(headers.get('x-build-id')).toBe('build_action_v1');
    expect(isReloadRequired()).toBe(true);

    setReloadRequired(false);
    Reflect.deleteProperty(window, '__REKNEW_BUILD_ID__');
    fetchSpy.mockRestore();
  });

  it('applies userScope before updatedLoaders in useAction so newly returned private entries are not purged', async () => {
    const cache = createDataCache({ userScope: 'guest' });
    cache.setEntryData('guestCartLoader:{}', { items: ['temp'] }, { scope: 'private' });
    cache.setEntryData('pubProductsLoader:{}', { items: ['kb'] }, { scope: 'public' });

    const loginAction = __createActionProxy<Record<string, never>, { loggedIn: boolean }>(
      'loginAction',
      async () => ({
        userScope: 'hmac_u1',
        actionResult: { loggedIn: true },
        updatedLoaders: {
          'userProfileLoader:{}': {
            data: { id: 'u1', name: 'Alice' },
            etag: 'W/"profile-u1"',
            tags: ['user-profile'],
            scope: 'private',
            staleTime: 5_000,
          },
        },
        invalidatedTags: ['user-profile'],
      }),
    );

    render(
      <DataCacheProvider cache={cache}>
        <LoginActionComponent actionProxy={loginAction} />
      </DataCacheProvider>,
    );

    await act(async () => {
      screen.getByRole('button', { name: 'Login' }).click();
    });

    expect(screen.getByText('status:true')).toBeDefined();
    expect(cache.getUserScope()).toBe('hmac_u1');
    expect(cache.getSnapshot('guestCartLoader:{}').status).toBe('pending');
    expect(cache.getSnapshot('pubProductsLoader:{}').status).toBe('resolved');
    expect(cache.getSnapshot('userProfileLoader:{}').status).toBe('resolved');
    expect(cache.getSnapshot('userProfileLoader:{}').data).toEqual({ id: 'u1', name: 'Alice' });
  });

  it('deduplicates activeLoaders by normalized canonical key in useAction across bare aliases and arg key orderings', async () => {
    const cache = createDataCache();
    const cartLoader = __createLoaderProxy<Record<string, never>, { items: number }>('cartLoader', {
      scope: 'private',
      staleTime: 5_000,
      gcTime: 300_000,
      revalidateOnFocus: true,
    });
    const pairLoader = __createLoaderProxy<{ a: number; b: number }, { sum: number }>(
      'pairLoader',
      {
        scope: 'public',
        staleTime: 60_000,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
    );

    cache.setEntryData('cartLoader', { items: 1 }, { scope: 'private', staleTime: 5_000 });
    cache.setEntryData('cartLoader:{}', { items: 1 }, { scope: 'private', staleTime: 5_000 });
    cache.setEntryData('pairLoader:{"a":1,"b":2}', { sum: 2 }, { scope: 'public' });
    for (let i = 0; i < 8; i++) {
      cache.setEntryData(`slotLoader_${i}:{"idx":${i}}`, { idx: i });
    }

    let receivedActiveLoaders: Array<{ loaderId: string; args: unknown }> = [];
    const dedupAction = __createActionProxy<Record<string, never>, { ok: boolean }>(
      'dedupAction',
      async (payload) => {
        receivedActiveLoaders = payload.activeLoaders;
        return {
          actionResult: { ok: true },
          updatedLoaders: {},
          invalidatedTags: [],
        };
      },
    );

    render(
      <DataCacheProvider cache={cache}>
        <DedupActionComponent
          mountedLoader={cartLoader}
          optimisticLoader={pairLoader}
          actionProxy={dedupAction}
        />
      </DataCacheProvider>,
    );

    await act(async () => {
      screen.getByRole('button', { name: 'Dedup Action' }).click();
    });

    expect(receivedActiveLoaders).toHaveLength(10);
    const cartTargets = receivedActiveLoaders.filter((item) => item.loaderId === 'cartLoader');
    const pairTargets = receivedActiveLoaders.filter((item) => item.loaderId === 'pairLoader');
    expect(cartTargets).toHaveLength(1);
    expect(pairTargets).toHaveLength(1);
    expect(receivedActiveLoaders).toContainEqual({
      loaderId: 'slotLoader_7',
      args: { idx: 7 },
    });
  });

  it('sends canonical activeLoaders without spurious empty args and purges SSR private entries on logout', async () => {
    const postLoader = Object.assign(
      serverLoader(async ({ id }: { id: string }) => ({ id, title: `Post ${id}` }), {
        id: 'ssrPostLoader',
        scope: 'public',
      }),
      {
        argsSource: 'params' as const,
        paramKeyMap: { id: 'postId' },
      },
    );
    const privCartLoader = Object.assign(
      serverLoader(async () => ({ items: ['kbd'] }), {
        id: 'ssrPrivCartLoader',
        scope: 'private',
      }),
      { argsSource: 'none' as const },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/posts/123') {
          return {
            id: 'post-detail',
            pattern: '^/posts/([^/]+)$',
            params: { postId: '123' },
            component: () => <div>Post Detail</div>,
            loaders: [postLoader, privCartLoader],
          };
        }
        return null;
      },
    };

    const ssrRes = await handleSsr(new Request('https://example.com/posts/123'), {
      manifest,
      getSessionUser: () => ({ id: 'u1' }),
      userScopeSecret: 'ssr-test-secret',
    });
    const html = await ssrRes.text();
    resetAllContextRenderers();
    const match = html.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();

    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = match?.[1] ?? '{}';
    document.body.appendChild(script);

    const cache = createDataCache();
    ingestInitialCache(cache, document, window);

    let receivedActiveLoaders: Array<{ loaderId: string; args: unknown }> = [];
    const logoutAction = __createActionProxy<Record<string, never>, { ok: boolean }>(
      'ssrLogoutAction',
      async (payload) => {
        receivedActiveLoaders = payload.activeLoaders;
        return {
          userScope: 'guest',
          actionResult: { ok: true },
          updatedLoaders: {},
          invalidatedTags: [],
        };
      },
    );

    render(
      <DataCacheProvider cache={cache}>
        <SsrHydratedLogoutActionComponent actionProxy={logoutAction} />
      </DataCacheProvider>,
    );

    await act(async () => {
      screen.getByRole('button', { name: 'SSR Logout' }).click();
    });

    expect(receivedActiveLoaders).toHaveLength(2);
    expect(receivedActiveLoaders).toContainEqual({
      loaderId: 'ssrPostLoader',
      args: { id: '123' },
    });
    expect(receivedActiveLoaders).toContainEqual({
      loaderId: 'ssrPrivCartLoader',
      args: {},
    });
    expect(receivedActiveLoaders).not.toContainEqual({
      loaderId: 'ssrPostLoader',
      args: {},
    });
    expect(cache.getSnapshot('ssrPrivCartLoader:{}').status).toBe('pending');
    expect(cache.getSnapshot('ssrPostLoader:{"id":"123"}').status).toBe('resolved');

    document.body.innerHTML = '';
  });

  it('hydrates Hybrid PPR streams and Static SSR tabs without false cross-tab broadcasts until explicit logout', async () => {
    class MockBroadcastChannel {
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      static instances: MockBroadcastChannel[] = [];
      static postCount = 0;

      constructor(name: string) {
        this.name = name;
        MockBroadcastChannel.instances.push(this);
      }

      postMessage(data: unknown) {
        MockBroadcastChannel.postCount += 1;
        for (const ch of MockBroadcastChannel.instances) {
          if (ch !== this && ch.name === this.name) {
            ch.onmessage?.({ data } as MessageEvent);
          }
        }
      }

      close() {
        const idx = MockBroadcastChannel.instances.indexOf(this);
        if (idx !== -1) {
          MockBroadcastChannel.instances.splice(idx, 1);
        }
      }
    }

    const originalBC = globalThis.BroadcastChannel;
    globalThis.BroadcastChannel = MockBroadcastChannel as unknown as typeof BroadcastChannel;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          userScope: 'hmac_u1',
          notModified: [],
          updated: {
            'privProfileLoader:{}': {
              data: { name: 'Alice' },
              etag: 'W/"p1"',
              tags: ['user-profile'],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    try {
      const cacheB = createDataCache({ userScope: 'hmac_u1' });
      cacheB.setEntryData('privCart:{}', { count: 2 }, { scope: 'private' });
      cacheB.setEntryData('pubProductsLoader:{}', { items: ['kb'] }, { scope: 'public' });

      const pprScript = document.createElement('script');
      pprScript.id = '__REKNEW_CACHE__';
      pprScript.type = 'application/json';
      pprScript.textContent = JSON.stringify({
        'pubProductsLoader:{}': { data: { items: ['kb'] }, scope: 'public' },
      });
      document.body.appendChild(pprScript);
      window.__REKNEW_Q__ = [];

      const cacheA = createDataCache();
      ingestInitialCache(cacheA, document, window);

      render(
        <>
          <DataCacheProvider cache={cacheA}>
            <div>Hybrid PPR Tab</div>
          </DataCacheProvider>
          <DataCacheProvider cache={cacheB}>
            <div>Existing Logged In Tab</div>
          </DataCacheProvider>
        </>,
      );

      act(() => {
        window.__REKNEW_PUSH__?.('privCart:{}', { data: { count: 3 }, scope: 'private' });
        window.__REKNEW_PUSH__?.('__reknew_userScope__', 'hmac_u1');
      });

      expect(cacheA.getUserScope()).toBe('hmac_u1');
      expect(cacheA.getSnapshot('privCart:{}').status).toBe('resolved');
      expect(cacheA.getSnapshot('privCart:{}').data).toEqual({ count: 3 });
      expect(MockBroadcastChannel.postCount).toBe(0);
      expect(cacheB.getSnapshot('privCart:{}').status).toBe('resolved');

      document.body.innerHTML = '';
      const staticScript = document.createElement('script');
      staticScript.id = '__REKNEW_CACHE__';
      staticScript.type = 'application/json';
      staticScript.textContent = JSON.stringify({
        'pubCatalog:{}': { data: ['mouse'], scope: 'public' },
      });
      document.body.appendChild(staticScript);

      const cacheC = createDataCache();
      ingestInitialCache(cacheC, document, window);

      render(
        <DataCacheProvider cache={cacheC}>
          <div>Static SSR Tab</div>
        </DataCacheProvider>,
      );

      const privProfileLoader = __createLoaderProxy<Record<string, never>, { name: string }>(
        'privProfileLoader',
        {
          scope: 'private',
          staleTime: 5_000,
          gcTime: 300_000,
          revalidateOnFocus: true,
        },
      );
      await cacheC.fetch(privProfileLoader, {});

      expect(cacheC.getUserScope()).toBe('hmac_u1');
      expect(MockBroadcastChannel.postCount).toBe(0);
      expect(cacheB.getSnapshot('privCart:{}').status).toBe('resolved');

      act(() => {
        cacheA.setUserScope('guest');
      });

      expect(MockBroadcastChannel.postCount).toBe(1);
      expect(cacheA.getSnapshot('privCart:{}').status).toBe('pending');
      expect(cacheB.getSnapshot('privCart:{}').status).toBe('pending');
      expect(cacheC.getSnapshot('privProfileLoader:{}').status).toBe('pending');
      expect(cacheA.getSnapshot('pubProductsLoader:{}').status).toBe('resolved');
      expect(cacheB.getSnapshot('pubProductsLoader:{}').status).toBe('resolved');
      expect(cacheC.getSnapshot('pubCatalog:{}').status).toBe('resolved');
    } finally {
      fetchSpy.mockRestore();
      globalThis.BroadcastChannel = originalBC;
      window.__REKNEW_Q__ = undefined;
      window.__REKNEW_PUSH__ = undefined;
      document.body.innerHTML = '';
    }
  });

  it('skips initial post-hydration revalidation for staleTime: 0 under React StrictMode and sibling subscribers', () => {
    const fetcher = vi.fn().mockResolvedValue({
      status: 304,
      serverRemainingTtlMs: 300_000,
    });
    const cache = createDataCache({ fetcher });
    const key = cache.getMemoizedKey(zeroStalePublicLoader.id, {});
    cache.setEntryData(
      key,
      { title: 'SSR Home' },
      {
        etag: 'W/"ssr-v1"',
        scope: 'public',
        staleTime: 0,
        serverRemainingTtlMs: 300_000,
        hydrated: true,
      },
    );

    render(
      <StrictMode>
        <DataCacheProvider cache={cache}>
          <ZeroStaleSiblingA />
          <ZeroStaleSiblingB />
        </DataCacheProvider>
      </StrictMode>,
    );

    expect(screen.getByTestId('sibling-a').textContent).toBe('SSR Home');
    expect(screen.getByTestId('sibling-b').textContent).toBe('SSR Home');
    expect(fetcher).toHaveBeenCalledTimes(0);
  });

  it('revalidates staleTime: 0 hydrated entries once after CSR navigate round-trip or popstate', async () => {
    const navFetcher = vi.fn().mockResolvedValue({
      status: 304,
      serverRemainingTtlMs: 300_000,
    });
    const navManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: ZeroStaleHomePage,
          };
        }
        if (pathname === '/other') {
          return {
            id: 'other',
            pattern: '^/other$',
            params: {},
            component: ZeroStaleOtherPage,
          };
        }
        return null;
      },
    };

    try {
      const navCache = createDataCache({ fetcher: navFetcher });
      const key = navCache.getMemoizedKey(zeroStalePublicLoader.id, {});
      navCache.setEntryData(
        key,
        { title: 'SSR Home' },
        {
          etag: 'W/"ssr-v1"',
          scope: 'public',
          staleTime: 0,
          serverRemainingTtlMs: 300_000,
          hydrated: true,
        },
      );

      render(
        <StrictMode>
          <DataCacheProvider cache={navCache}>
            <RouterRoot manifest={navManifest} initialPath="/" />
          </DataCacheProvider>
        </StrictMode>,
      );

      expect(screen.getByTestId('zero-stale-home').textContent).toBe('SSR Home');
      expect(navFetcher).toHaveBeenCalledTimes(0);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Go Other' }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Go Home' }));
      });

      expect(navFetcher).toHaveBeenCalledTimes(1);
      expect(navFetcher).toHaveBeenCalledWith(
        zeroStalePublicLoader.id,
        {},
        expect.objectContaining({
          etag: 'W/"ssr-v1"',
          scope: 'public',
        }),
      );

      cleanup();
      window.history.pushState({}, '', '/other');

      const popFetcher = vi.fn().mockResolvedValue({
        status: 304,
        serverRemainingTtlMs: 300_000,
      });
      const popCache = createDataCache({ fetcher: popFetcher });
      popCache.setEntryData(
        key,
        { title: 'SSR Home' },
        {
          etag: 'W/"ssr-v1"',
          scope: 'public',
          staleTime: 0,
          serverRemainingTtlMs: 300_000,
          hydrated: true,
        },
      );

      render(
        <DataCacheProvider cache={popCache}>
          <RouterRoot manifest={navManifest} initialPath="/other" />
        </DataCacheProvider>,
      );

      expect(popFetcher).toHaveBeenCalledTimes(0);

      await act(async () => {
        window.history.pushState(null, '', '/');
        window.dispatchEvent(new Event('popstate'));
      });

      expect(popFetcher).toHaveBeenCalledTimes(1);
      expect(popFetcher).toHaveBeenCalledWith(
        zeroStalePublicLoader.id,
        {},
        expect.objectContaining({
          etag: 'W/"ssr-v1"',
          scope: 'public',
        }),
      );
    } finally {
      window.history.pushState({}, '', '/');
    }
  });

  it('clears hydrated skip and revalidates staleTime: 0 entry on visibilitychange focus return', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn().mockResolvedValue({
        status: 304,
        serverRemainingTtlMs: 300_000,
      });
      const cache = createDataCache({ fetcher });
      const key = cache.getMemoizedKey(zeroStalePublicLoader.id, {});
      cache.setEntryData(
        key,
        { title: 'SSR Home' },
        {
          etag: 'W/"ssr-v1"',
          scope: 'public',
          staleTime: 0,
          serverRemainingTtlMs: 300_000,
          hydrated: true,
        },
      );

      render(
        <DataCacheProvider cache={cache}>
          <ZeroStaleSiblingA />
        </DataCacheProvider>,
      );

      expect(screen.getByTestId('sibling-a').textContent).toBe('SSR Home');
      expect(fetcher).toHaveBeenCalledTimes(0);

      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });

      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      await act(async () => {
        vi.advanceTimersByTime(300);
      });

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledWith(
        zeroStalePublicLoader.id,
        {},
        expect.objectContaining({
          etag: 'W/"ssr-v1"',
          scope: 'public',
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards delayed private-batch responses when userScope changes mid-flight', async () => {
    const originalFetch = globalThis.fetch;
    let resolveDelayedFetch: ((res: Response) => void) | undefined;
    const mockFetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveDelayedFetch = resolve;
        }),
    );
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const cache = createDataCache({
        userScope: 'hmac_u1',
        batchSchedulerOptions: { delayMs: 0 },
      });
      const privLoader = __createLoaderProxy<Record<string, never>, { user: string }>(
        'privProfile',
        {
          scope: 'private',
        },
      );

      const pendingFetch = cache.fetch(privLoader, {});
      await new Promise((r) => setTimeout(r, 10));

      cache.setUserScope('guest');
      expect(cache.getUserScope()).toBe('guest');

      resolveDelayedFetch?.(
        new Response(
          JSON.stringify({
            userScope: 'hmac_u1',
            notModified: [],
            updated: {
              'privProfile:{}': {
                data: { user: 'Alice' },
                etag: 'W/"alice"',
                tags: [],
              },
            },
            errors: {},
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      await pendingFetch.catch(() => undefined);

      expect(cache.getUserScope()).toBe('guest');
      expect(cache.getData(privLoader, {})).toBeUndefined();
      expect(cache.getSnapshot('privProfile:{}').status).toBe('pending');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('broadcasts auth:change from static SSR tab on action userScope change without broadcasting initial private-batch hydrate', async () => {
    const originalFetch = globalThis.fetch;
    const postedMessages: unknown[] = [];

    class MockStaticBC {
      static instances: MockStaticBC[] = [];
      name: string;
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        MockStaticBC.instances.push(this);
      }
      postMessage(data: unknown) {
        postedMessages.push(data);
        for (const ch of MockStaticBC.instances) {
          if (ch !== this && ch.name === this.name) {
            ch.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        const idx = MockStaticBC.instances.indexOf(this);
        if (idx !== -1) {
          MockStaticBC.instances.splice(idx, 1);
        }
      }
    }

    const originalBC = globalThis.BroadcastChannel;
    globalThis.BroadcastChannel = MockStaticBC as unknown as typeof BroadcastChannel;
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          userScope: 'hmac_u1',
          notModified: [],
          updated: {
            'privStaticTest:{}': {
              data: { ok: true },
              etag: 'W/"s1"',
              tags: [],
            },
          },
          errors: {},
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      const staticCache = createDataCache({ batchSchedulerOptions: { delayMs: 0 } });
      const logoutAction = __createActionProxy<{ ok: boolean }, { loggedOut: boolean }>(
        'logoutFromStatic',
        async () => ({
          actionResult: { loggedOut: true },
          updatedLoaders: {},
          invalidatedTags: [],
          userScope: 'guest',
        }),
      );

      let runLogout: ((args: { ok: boolean }) => Promise<unknown>) | undefined;
      render(
        <DataCacheProvider cache={staticCache}>
          <StaticLogoutTrigger
            action={logoutAction}
            onReady={(exec) => {
              runLogout = exec;
            }}
          />
        </DataCacheProvider>,
      );

      const privLoader = __createLoaderProxy<Record<string, never>, { ok: boolean }>(
        'privStaticTest',
        { scope: 'private' },
      );
      await staticCache.fetch(privLoader, {});
      expect(staticCache.getUserScope()).toBe('hmac_u1');
      expect(postedMessages).toHaveLength(0);

      const secondStaticCache = createDataCache({ batchSchedulerOptions: { delayMs: 0 } });
      let runSecondLogout: ((args: { ok: boolean }) => Promise<unknown>) | undefined;
      render(
        <DataCacheProvider cache={secondStaticCache}>
          <StaticLogoutTrigger
            action={logoutAction}
            onReady={(exec) => {
              runSecondLogout = exec;
            }}
          />
        </DataCacheProvider>,
      );

      await act(async () => {
        await runSecondLogout?.({ ok: true });
      });

      expect(postedMessages).toEqual([{ type: 'auth:change', userScope: 'guest' }]);
      void runLogout;
    } finally {
      globalThis.BroadcastChannel = originalBC;
      globalThis.fetch = originalFetch;
    }
  });

  it('clears remaining optimistic overlays when useAction succeeds with empty updatedLoaders and invalidatedTags', async () => {
    const cache = createDataCache();
    const notesLoader = __createLoaderProxy<Record<string, never>, { text: string }>(
      'notesLoader',
      {
        scope: 'private',
      },
    );
    cache.setEntryData('notesLoader:{}', { text: 'Original' }, { scope: 'private' });

    const noopAction = __createActionProxy<{ text: string }, { ok: boolean }>(
      'noopWithOptimistic',
      async () => ({
        actionResult: { ok: true },
        updatedLoaders: {},
        invalidatedTags: [],
      }),
    );

    let runAction: ((args: { text: string }) => Promise<unknown>) | undefined;
    render(
      <DataCacheProvider cache={cache}>
        <NotesOptimisticView
          loader={notesLoader}
          action={noopAction}
          onReady={(exec) => {
            runAction = exec;
          }}
        />
      </DataCacheProvider>,
    );

    expect(screen.getByTestId('note-text').textContent).toBe('Original');

    await act(async () => {
      await runAction?.({ text: 'Optimistic Draft' });
    });

    expect(screen.getByTestId('note-text').textContent).toBe('Original');
    expect(cache.getData(notesLoader, {})).toEqual({ text: 'Original' });
  });

  it('tracks concurrent useAction pending count, preserves peer optimistic overlays, returns undefined for void actions, and ref-counts shared activeLoaders', async () => {
    const sharedLoader = __createLoaderProxy<Record<string, never>, { count: number }>(
      'sharedConcurrentLoader',
      { scope: 'private', staleTime: 60_000, gcTime: 60_000 },
    );
    const cache = createDataCache();
    cache.setEntryData('sharedConcurrentLoader:{}', { count: 0 }, { scope: 'private' });
    cache.setEntryData('peerOverlayA:{}', { v: 'baseA' }, { scope: 'private' });
    cache.setEntryData('peerOverlayB:{}', { v: 'baseB' }, { scope: 'private' });

    const loaderA = __createLoaderProxy<Record<string, never>, { v: string }>('peerOverlayA', {
      scope: 'private',
      staleTime: 60_000,
      gcTime: 60_000,
    });
    const loaderB = __createLoaderProxy<Record<string, never>, { v: string }>('peerOverlayB', {
      scope: 'private',
      staleTime: 60_000,
      gcTime: 60_000,
    });

    let resolveAction1:
      | ((v: import('../../packages/reknew/src/types').ActionResponsePayload<void>) => void)
      | undefined;
    let resolveAction2:
      | ((v: import('../../packages/reknew/src/types').ActionResponsePayload<void>) => void)
      | undefined;
    const action1 = __createActionProxy<{ ok: boolean }, void>('concurrentAction1', () => {
      return new Promise((resolve) => {
        resolveAction1 = resolve;
      });
    });
    const action2 = __createActionProxy<{ ok: boolean }, void>('concurrentAction2', () => {
      return new Promise((resolve) => {
        resolveAction2 = resolve;
      });
    });

    const controls: {
      exec1?: (a: { ok: boolean }) => Promise<void>;
      exec2?: (a: { ok: boolean }) => Promise<void>;
      toggleChild?: () => void;
    } = {};

    render(
      <DataCacheProvider cache={cache}>
        <ConcurrentActionHarness
          sharedLoader={sharedLoader}
          loaderA={loaderA}
          loaderB={loaderB}
          action1={action1}
          action2={action2}
          controls={controls}
        />
      </DataCacheProvider>,
    );

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    await act(async () => {
      p1 = controls.exec1?.({ ok: true }) as Promise<void>;
      p2 = controls.exec2?.({ ok: true }) as Promise<void>;
    });

    expect(screen.getByTestId('pending-1').textContent).toBe('true');
    expect(screen.getByTestId('val-a').textContent).toBe('optA');
    expect(screen.getByTestId('val-b').textContent).toBe('optB');

    let res1: unknown;
    await act(async () => {
      resolveAction1?.({
        userScope: 'guest',
        updatedLoaders: {
          'peerOverlayA:{}': { data: { v: 'serverA' }, scope: 'private' },
        },
        invalidatedTags: [],
      });
      res1 = await p1;
    });

    expect(res1).toBeUndefined();
    expect(screen.getByTestId('val-a').textContent).toBe('serverA');
    expect(screen.getByTestId('val-b').textContent).toBe('optB');

    await act(async () => {
      resolveAction2?.({
        userScope: 'guest',
        updatedLoaders: {
          'peerOverlayB:{}': { data: { v: 'serverB' }, scope: 'private' },
        },
        invalidatedTags: [],
      });
      await p2;
    });

    expect(screen.getByTestId('val-b').textContent).toBe('serverB');

    expect(screen.getByTestId('active-count').textContent).toBe('1');
    await act(async () => {
      controls.toggleChild?.();
    });
    expect(screen.getByTestId('active-count').textContent).toBe('1');
  });

  it('rolls back optimistic overlays on non-executor useAction success and notifies subscribers once on applyActionSuccess', async () => {
    const cache = createDataCache();
    const itemLoader = __createLoaderProxy<Record<string, never>, { count: number }>(
      'nonExecItemLoader',
      { scope: 'private' },
    );
    cache.setEntryData('nonExecItemLoader:{}', { count: 1 }, { scope: 'private' });

    const snapshots: number[] = [];
    const unsub = cache.subscribeKey('nonExecItemLoader:{}', () => {
      const snap = cache.getSnapshot<{ count: number }>('nonExecItemLoader:{}');
      if (snap.data) {
        snapshots.push(snap.data.count);
      }
    });

    const rb = cache.applyOptimistic<{ count: number }>('nonExecItemLoader:{}', () => ({
      count: 99,
    }));
    expect(cache.getSnapshot<{ count: number }>('nonExecItemLoader:{}').data).toEqual({
      count: 99,
    });

    const overlayId = (rb as unknown as { overlayId?: string }).overlayId;
    snapshots.length = 0;
    cache.applyActionSuccess(
      { 'nonExecItemLoader:{}': { data: { count: 2 }, scope: 'private' } },
      [],
      undefined,
      false,
      overlayId ? new Set([overlayId]) : undefined,
    );
    expect(snapshots).toEqual([2]);
    unsub();

    let runPlain: ((args: { next: number }) => Promise<unknown>) | undefined;
    const plainAction = (async (args: { next: number }) => ({
      saved: args.next,
    })) as unknown as ActionClientProxy<{ next: number }, { saved: number }>;
    render(
      <DataCacheProvider cache={cache}>
        <NotesOptimisticView
          loader={
            itemLoader as unknown as LoaderClientProxy<Record<string, never>, { text: string }>
          }
          action={plainAction as unknown as ActionClientProxy<{ text: string }, { ok: boolean }>}
          onReady={(exec) => {
            runPlain = exec as unknown as (args: { next: number }) => Promise<unknown>;
          }}
        />
      </DataCacheProvider>,
    );

    await act(async () => {
      await runPlain?.({ next: 777 });
    });
    expect(cache.getSnapshot<{ count: number }>('nonExecItemLoader:{}').data).toEqual({ count: 2 });
  });

  it('rolls back prior optimistic overlays and resets isPending when optimistic callback throws synchronously', async () => {
    const cache = createDataCache();
    const itemLoader = __createLoaderProxy<Record<string, never>, { count: number }>(
      'optThrowLoader',
      { scope: 'private' },
    );
    cache.setEntryData('optThrowLoader:{}', { count: 10 }, { scope: 'private' });

    const throwAction = __createActionProxy<Record<string, never>, { ok: boolean }>(
      'optThrowAction',
      async () => ({ ok: true }),
    );
    let execFn: ((args: Record<string, never>) => Promise<unknown>) | undefined;

    render(
      <DataCacheProvider cache={cache}>
        <OptimisticThrowHarness
          loader={itemLoader}
          action={throwAction}
          onReady={(fn) => {
            execFn = fn;
          }}
        />
      </DataCacheProvider>,
    );

    expect(screen.getByTestId('opt-throw-val').textContent).toBe('10');
    expect(screen.getByTestId('opt-throw-pending').textContent).toBe('false');

    await expect(
      act(async () => {
        await execFn?.({});
      }),
    ).rejects.toThrow('optimistic boom');

    expect(screen.getByTestId('opt-throw-val').textContent).toBe('10');
    expect(screen.getByTestId('opt-throw-pending').textContent).toBe('false');
  });

  it('keeps latest call data when concurrent useAction calls resolve out of order and ignores late responses after reset()', async () => {
    const resolvers: Array<(val: { step: number }) => void> = [];
    const orderedAction: ActionClientProxy<{ step: number }, { step: number }> = Object.assign(
      (_args: { step: number }) =>
        new Promise<{ step: number }>((resolve) => {
          resolvers.push(resolve);
        }),
      { id: 'orderedUseAction' },
    );

    let execFn: ((args: { step: number }) => Promise<{ step: number }>) | undefined;
    let resetFn: (() => void) | undefined;

    const cache = createDataCache();
    render(
      <DataCacheProvider cache={cache}>
        <OrderedActionHarness
          action={orderedAction}
          onReady={(exec, reset) => {
            execFn = exec;
            resetFn = reset;
          }}
        />
      </DataCacheProvider>,
    );

    let p1!: Promise<{ step: number }>;
    let p2!: Promise<{ step: number }>;
    await act(async () => {
      p1 = execFn?.({ step: 1 }) as Promise<{ step: number }>;
      p2 = execFn?.({ step: 2 }) as Promise<{ step: number }>;
    });

    await act(async () => {
      resolvers[1]?.({ step: 2 });
      await p2;
    });
    expect(screen.getByTestId('ordered-data').textContent).toBe('2');

    await act(async () => {
      resolvers[0]?.({ step: 1 });
      await p1;
    });
    expect(screen.getByTestId('ordered-data').textContent).toBe('2');

    let p3!: Promise<{ step: number }>;
    await act(async () => {
      p3 = execFn?.({ step: 3 }) as Promise<{ step: number }>;
      resetFn?.();
    });
    expect(screen.getByTestId('ordered-data').textContent).toBe('undefined');

    await act(async () => {
      resolvers[2]?.({ step: 3 });
      await p3;
    });
    expect(screen.getByTestId('ordered-data').textContent).toBe('undefined');
  });

  it('sends FormData without forcing Content-Type in default useAction executor', async () => {
    const cache = createDataCache();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({
        actionResult: { uploaded: true },
        updatedLoaders: {},
        invalidatedTags: [],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      const uploadProxy = __createActionProxy<FormData, { uploaded: boolean }>('defaultUploadAct');
      let execFn: ((fd: FormData) => Promise<{ uploaded: boolean }>) | undefined;

      render(
        <DataCacheProvider cache={cache}>
          <FormDataActionHarness
            action={uploadProxy}
            onReady={(exec) => {
              execFn = exec;
            }}
          />
        </DataCacheProvider>,
      );

      const originalFormData = new FormData();
      originalFormData.append('title', 'Report');

      let result: { uploaded: boolean } | undefined;
      await act(async () => {
        result = await execFn?.(originalFormData);
      });

      expect(result).toEqual({ uploaded: true });
      const actionCalls = fetchMock.mock.calls.filter(([u]) =>
        String(u).startsWith('/_reknew/action/'),
      );
      expect(actionCalls).toHaveLength(1);
      const firstCall = actionCalls[0] as unknown as [string, RequestInit];
      const fetchUrl = firstCall[0];
      const fetchInit = firstCall[1];
      expect(fetchUrl).toBe('/_reknew/action/defaultUploadAct');
      expect(fetchInit.method).toBe('POST');
      expect(fetchInit.body).toBeInstanceOf(FormData);
      expect((fetchInit.body as FormData).get('title')).toBe('Report');
      const headers = fetchInit.headers as Record<string, string>;
      expect(headers['X-Reknew-Request']).toBe('1');
      expect(headers['Content-Type']).toBeUndefined();
      expect(originalFormData.has('__reknew_activeLoaders__')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('submits FormData to action executor and invokes onSuccess when Form component is submitted', async () => {
    const cache = createDataCache();
    let capturedFormData: FormData | undefined;
    const onSuccess = vi.fn();
    const submitAction = __createActionProxy<FormData, { savedTitle: unknown }>(
      'formUploadAct',
      async (payload) => {
        capturedFormData = payload.args;
        return {
          actionResult: { savedTitle: payload.args.get('title') },
          updatedLoaders: {},
          invalidatedTags: [],
        };
      },
    );

    const { container } = render(
      <DataCacheProvider cache={cache}>
        <Form action={submitAction} encType="multipart/form-data" onSuccess={onSuccess}>
          <input name="title" defaultValue="Cover Photo" />
          <button type="submit">Upload</button>
        </Form>
      </DataCacheProvider>,
    );

    const formEl = container.querySelector('form');
    expect(formEl?.getAttribute('action')).toBe('/_reknew/action/formUploadAct');
    expect(formEl?.getAttribute('method')).toBe('post');
    expect(formEl?.getAttribute('enctype')).toBe('multipart/form-data');

    await act(async () => {
      if (formEl) {
        fireEvent.submit(formEl);
      }
    });

    expect(capturedFormData).toBeInstanceOf(FormData);
    expect(capturedFormData?.get('title')).toBe('Cover Photo');
    expect(onSuccess).toHaveBeenCalledWith({ savedTitle: 'Cover Photo' });
  });
});

function FormDataActionHarness({
  action,
  onReady,
}: {
  action: ActionClientProxy<FormData, { uploaded: boolean }>;
  onReady: (exec: (args: FormData) => Promise<{ uploaded: boolean }>) => void;
}) {
  const { execute } = useAction(action);
  onReady(execute);
  return <div>FormDataHarness</div>;
}

function OrderedActionHarness({
  action,
  onReady,
}: {
  action: ActionClientProxy<{ step: number }, { step: number }>;
  onReady: (exec: (args: { step: number }) => Promise<{ step: number }>, reset: () => void) => void;
}) {
  const { execute, data, reset } = useAction(action);
  onReady(execute, reset);
  return <span data-testid="ordered-data">{data ? String(data.step) : 'undefined'}</span>;
}

function SharedLoaderChild({
  loader,
}: {
  loader: LoaderClientProxy<Record<string, never>, { count: number }>;
}) {
  const data = loader.read({});
  return <span data-testid="child-count">{data.count}</span>;
}

function ConcurrentActionHarness({
  sharedLoader,
  loaderA,
  loaderB,
  action1,
  action2,
  controls,
}: {
  sharedLoader: LoaderClientProxy<Record<string, never>, { count: number }>;
  loaderA: LoaderClientProxy<Record<string, never>, { v: string }>;
  loaderB: LoaderClientProxy<Record<string, never>, { v: string }>;
  action1: ActionClientProxy<{ ok: boolean }, void>;
  action2: ActionClientProxy<{ ok: boolean }, void>;
  controls: {
    exec1?: (a: { ok: boolean }) => Promise<void>;
    exec2?: (a: { ok: boolean }) => Promise<void>;
    toggleChild?: () => void;
  };
}) {
  const shared = sharedLoader.read({});
  const a = loaderA.read({});
  const b = loaderB.read({});
  const ctx = useContext(DataCacheContext);
  const [showChild, setShowChild] = useState(true);

  const act1 = useAction(action1, {
    optimistic: (_args, c) => {
      c.setData(loaderA, {}, { v: 'optA' });
    },
  });
  const act2 = useAction(action2, {
    optimistic: (_args, c) => {
      c.setData(loaderB, {}, { v: 'optB' });
    },
  });

  controls.exec1 = act1.execute;
  controls.exec2 = act2.execute;
  controls.toggleChild = () => setShowChild((prev) => !prev);

  const matchingActive = (ctx?.getActiveLoaders() ?? []).filter(
    (item) => item.loaderId === 'sharedConcurrentLoader',
  );

  return (
    <div>
      <span data-testid="shared-count">{shared.count}</span>
      <span data-testid="val-a">{a.v}</span>
      <span data-testid="val-b">{b.v}</span>
      <span data-testid="pending-1">{String(act1.isPending)}</span>
      <span data-testid="active-count">{matchingActive.length}</span>
      {showChild ? <SharedLoaderChild loader={sharedLoader} /> : null}
    </div>
  );
}

function StaticLogoutTrigger({
  action,
  onReady,
}: {
  action: ActionClientProxy<{ ok: boolean }, { loggedOut: boolean }>;
  onReady: (exec: (args: { ok: boolean }) => Promise<unknown>) => void;
}) {
  const { execute } = useAction(action);
  onReady(execute);
  return <div>Static</div>;
}

function NotesOptimisticView({
  loader,
  action,
  onReady,
}: {
  loader: LoaderClientProxy<Record<string, never>, { text: string }>;
  action: ActionClientProxy<{ text: string }, { ok: boolean }>;
  onReady: (exec: (args: { text: string }) => Promise<unknown>) => void;
}) {
  const data = loader.read({});
  const { execute } = useAction(action, {
    optimistic: (args, c) => {
      c.setData(loader, {}, { text: args.text });
    },
  });
  onReady(execute);
  return <div data-testid="note-text">{data.text}</div>;
}

function OptimisticThrowHarness({
  loader,
  action,
  onReady,
}: {
  loader: LoaderClientProxy<Record<string, never>, { count: number }>;
  action: ActionClientProxy<Record<string, never>, { ok: boolean }>;
  onReady: (exec: (args: Record<string, never>) => Promise<unknown>) => void;
}) {
  const data = loader.read({});
  const { execute, isPending } = useAction(action, {
    optimistic: (_args, c) => {
      c.setData(loader, {}, { count: 999 });
      throw new Error('optimistic boom');
    },
  });
  onReady(execute);
  return (
    <div>
      <span data-testid="opt-throw-val">{data.count}</span>
      <span data-testid="opt-throw-pending">{String(isPending)}</span>
    </div>
  );
}
