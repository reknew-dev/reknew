import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import {
  hydrateClient,
  ingestInitialCache,
  isExpectedShellAbortError,
} from '../../packages/reknew/src/runtime/client-entry';
import {
  __createLoaderProxy,
  useLoaderData,
} from '../../packages/reknew/src/runtime/react/use-loader-data';
import { getClientBuildId, setClientBuildId } from '../../packages/reknew/src/runtime/version-skew';
import type { RouteManifest } from '../../packages/reknew/src/types';

const articleLoader = __createLoaderProxy<{ id: string }, { title: string }>('articleLoader', {
  scope: 'public',
  staleTime: 60_000,
  gcTime: 300_000,
  revalidateOnFocus: true,
});

function ArticleApp() {
  const data = useLoaderData(articleLoader, { id: '1' });
  return (
    <main>
      <h1>{data.title}</h1>
    </main>
  );
}

describe('client-entry hydration and streaming queue', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.__REKNEW_Q__ = [];
    window.__REKNEW_PUSH__ = undefined;
  });

  it('ingests initial cache from #__REKNEW_CACHE__ and drains window.__REKNEW_Q__', () => {
    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = JSON.stringify({
      'post:1': { data: { title: 'Post 1' }, etag: 'W/"tag1"' },
    });
    document.body.appendChild(script);

    window.__REKNEW_Q__ = [['post:2', { data: { title: 'Post 2' }, etag: 'W/"tag2"' }]];

    const cache = createDataCache();
    ingestInitialCache(cache, document, window);

    expect(cache.getSnapshot('post:1').data).toEqual({ title: 'Post 1' });
    expect(cache.getSnapshot('post:2').data).toEqual({ title: 'Post 2' });
    expect(window.__REKNEW_Q__.length).toBe(0);
  });

  it('binds window.__REKNEW_PUSH__ to live DataCache', () => {
    const cache = createDataCache();
    ingestInitialCache(cache, document, window);

    expect(typeof window.__REKNEW_PUSH__).toBe('function');

    window.__REKNEW_PUSH__?.('stream:3', {
      data: { title: 'Live Streaming Chunk' },
      etag: 'W/"chunk3"',
    });

    expect(cache.getSnapshot('stream:3').data).toEqual({
      title: 'Live Streaming Chunk',
    });
  });

  it('hydrates root component using hydrateClient without cache misses', () => {
    const rootEl = document.createElement('div');
    rootEl.id = 'root';
    rootEl.innerHTML = '<main><h1>Article 1</h1></main>';
    document.body.appendChild(rootEl);

    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = JSON.stringify({
      'articleLoader:{"id":"1"}': {
        data: { title: 'Article 1' },
        staleTime: 60_000,
        serverRemainingTtlMs: 60_000,
      },
    });
    document.body.appendChild(script);

    const { cache, root } = hydrateClient({
      rootElement: rootEl,
      element: <ArticleApp />,
    });

    expect(cache.getSnapshot('articleLoader:{"id":"1"}').data).toEqual({ title: 'Article 1' });
    expect(root).toBeDefined();
  });

  it('resolves initial route loader args, tracks hoisted keys, and emits Hydrate telemetry with accurate TTL', () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const rootEl = document.createElement('div');
    rootEl.id = 'root';
    rootEl.innerHTML = '<main><h1>Article 1</h1></main>';
    document.body.appendChild(rootEl);

    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = JSON.stringify({
      'articleLoader:{"id":"1"}': {
        data: { title: 'Article 1' },
        staleTime: 60_000,
        serverRemainingTtlMs: 60_000,
        tags: ['article:1'],
      },
    });
    document.body.appendChild(script);

    const mockManifest = {
      routes: [
        {
          id: 'article_detail',
          pattern: '^/articles/([^/]+)$',
          component: ArticleApp,
          loaders: [
            {
              id: 'articleLoader',
              argsSource: 'params',
              paramKeyMap: { id: 'id' },
              options: { scope: 'public' },
            },
          ],
        },
      ],
      match(pathname: string) {
        if (pathname === '/articles/1') {
          return {
            ...this.routes[0],
            params: { id: '1' },
            chunks: ['ArticleApp'],
            loaders: this.routes[0]?.loaders,
          };
        }
        return null;
      },
    };

    const { cache } = hydrateClient({
      rootElement: rootEl,
      element: <ArticleApp />,
      manifest: mockManifest as unknown as RouteManifest,
      pathname: '/articles/1',
    });

    expect(fetchSpy).toHaveBeenCalled();
    const [debugUrl, debugInit] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(debugUrl).toBe('/_reknew/debug');
    const debugEvent = JSON.parse(debugInit.body as string);
    expect(debugEvent.type).toBe('Hydrate');
    expect(debugEvent.path).toBe('/articles/1');
    expect(debugEvent.loaders).toBeDefined();
    expect(debugEvent.loaders.length).toBe(1);
    expect(debugEvent.loaders[0].name).toBe('articleLoader');
    expect(debugEvent.loaders[0].args).toEqual({ id: '1' });
    expect(debugEvent.loaders[0].ttlSeconds).toBeGreaterThanOrEqual(59);
    expect(debugEvent.loaders[0].tags).toEqual(['article:1']);

    expect(cache.isHoistedKey?.('articleLoader:{"id":"1"}')).toBe(true);
  });

  it('hydrates userScope and buildId from #__REKNEW_CACHE__ without polluting cache entries', () => {
    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = JSON.stringify({
      userScope: 'hmac_user_42',
      buildId: 'build_ssr_99',
      'post:1': { data: { title: 'Post 1' }, scope: 'private' },
    });
    document.body.appendChild(script);

    const cache = createDataCache();
    ingestInitialCache(cache, document, window);

    expect(cache.getUserScope()).toBe('hmac_user_42');
    expect(cache.getSnapshot('userScope').status).toBe('pending');
    expect(cache.getSnapshot('buildId').status).toBe('pending');
    expect(getClientBuildId()).toBe('build_ssr_99');
    expect((window as { __REKNEW_BUILD_ID__?: string }).__REKNEW_BUILD_ID__).toBe('build_ssr_99');

    setClientBuildId(undefined);
    Reflect.deleteProperty(window, '__REKNEW_BUILD_ID__');
  });

  it('hydrates userScope silently from #__REKNEW_CACHE__ and __reknew_userScope__ pushes without triggering scope listeners or purging private entries', () => {
    const scopeListener = vi.fn();
    const cache = createDataCache();
    cache.subscribeUserScope?.(scopeListener);

    window.__REKNEW_Q__ = [['privCart:{}', { data: { count: 1 }, scope: 'private' }]];
    ingestInitialCache(cache, document, window);

    window.__REKNEW_PUSH__?.('privExtra:{}', { data: { ok: true }, scope: 'private' });
    window.__REKNEW_PUSH__?.('__reknew_userScope__', 'hmac_u1');

    expect(cache.getUserScope()).toBe('hmac_u1');
    expect(scopeListener).not.toHaveBeenCalled();
    expect(cache.getSnapshot('privCart:{}').status).toBe('resolved');
    expect(cache.getSnapshot('privExtra:{}').status).toBe('resolved');

    window.__REKNEW_PUSH__?.('__reknew_userScope__', 'guest');
    expect(cache.getUserScope()).toBe('hmac_u1');
    expect(scopeListener).not.toHaveBeenCalled();
    expect(cache.getSnapshot('privCart:{}').status).toBe('resolved');
  });

  it('defers #__REKNEW_CACHE__ ingestion until DOMContentLoaded when document is still loading', () => {
    const cache = createDataCache();
    const originalDescriptor = Object.getOwnPropertyDescriptor(document, 'readyState');
    Object.defineProperty(document, 'readyState', {
      configurable: true,
      get: () => 'loading',
    });

    try {
      ingestInitialCache(cache, document, window);
      expect(cache.getSnapshot('deferredKey:{}').status).toBe('pending');

      const script = document.createElement('script');
      script.id = '__REKNEW_CACHE__';
      script.type = 'application/json';
      script.textContent = JSON.stringify({
        'deferredKey:{}': { data: { loaded: true }, scope: 'public' },
      });
      document.body.appendChild(script);

      document.dispatchEvent(new Event('DOMContentLoaded'));
      expect(cache.getSnapshot('deferredKey:{}').status).toBe('resolved');
      expect(cache.getSnapshot('deferredKey:{}').data).toEqual({ loaded: true });
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(document, 'readyState', originalDescriptor);
      } else {
        Reflect.deleteProperty(document, 'readyState');
      }
    }
  });

  it('routes streamed error and redirect control envelopes away from permanent resolved cache', async () => {
    const cache = createDataCache({ suspendOnMissing: true });
    ingestInitialCache(cache, document, window);

    const pendingRedirectPromise = cache.getOrCreatePromise(
      { id: 'redirKey', options: { scope: 'private' }, read: () => undefined as never },
      {},
      'redirKey:{}',
    );

    window.__REKNEW_PUSH__?.('failKey:{}', {
      data: { $type: 'error', message: 'DB failed' },
      scope: 'private',
    });

    const failSnap = cache.getSnapshot('failKey:{}');
    expect(failSnap.status).toBe('error');
    expect(failSnap.error?.message).toBe('DB failed');
    cache.clearErrorEntries?.();
    expect(cache.getSnapshot('failKey:{}').status).toBe('pending');

    window.__REKNEW_PUSH__?.('redirKey:{}', {
      data: { $type: 'redirect', location: '/login', status: 302 },
      scope: 'private',
    });

    await expect(pendingRedirectPromise).resolves.toEqual({
      $type: 'redirect',
      location: '/login',
      status: 302,
    });
    expect(cache.getSnapshot('redirKey:{}').status).toBe('pending');
  });

  it('identifies expected SHELL boundary abort errors while preserving unexpected errors', () => {
    expect(isExpectedShellAbortError(new Error('__REKNEW_SHELL_BOUNDARY__'))).toBe(true);
    expect(isExpectedShellAbortError(new Error('Switched to client rendering'))).toBe(true);
    expect(
      isExpectedShellAbortError(new Error('The server rendering aborted before completion')),
    ).toBe(true);
    expect(isExpectedShellAbortError('__REKNEW_SHELL_BOUNDARY__')).toBe(true);
    expect(isExpectedShellAbortError(new Error('Hydration failed due to mismatch'))).toBe(false);
    expect(isExpectedShellAbortError(null)).toBe(false);
    expect(
      isExpectedShellAbortError(
        new Error('Minified React error #419; visit https://react.dev/errors/419'),
        true,
      ),
    ).toBe(true);
    expect(
      isExpectedShellAbortError(
        new Error('Minified React error #419; visit https://react.dev/errors/419'),
      ),
    ).toBe(false);
    expect(
      isExpectedShellAbortError(
        new Error('Minified React error #418; visit https://react.dev/errors/418'),
        true,
      ),
    ).toBe(false);
  });

  it('detects __notFound: true via isInitialNotFound and skips storing __notFound as a DataCache entry', async () => {
    const { isInitialNotFound } = await import('../../packages/reknew/src/runtime/client-entry');
    document.body.innerHTML = '';
    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = JSON.stringify({
      __notFound: true,
      buildId: 'nf-build',
      'navLoader:{}': { data: { ok: true }, scope: 'public', staleTime: 60_000 },
    });
    document.body.appendChild(script);

    expect(isInitialNotFound(document)).toBe(true);

    const cache = createDataCache({});
    ingestInitialCache(cache, document, window);
    expect(cache.getSnapshot('__notFound').status).toBe('pending');
    expect(cache.getSnapshot('navLoader:{}').data).toEqual({ ok: true });
  });
});
