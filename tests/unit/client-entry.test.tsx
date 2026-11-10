import { beforeEach, describe, expect, it } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { hydrateClient, ingestInitialCache } from '../../packages/reknew/src/runtime/client-entry';
import {
  __createLoaderProxy,
  useLoaderData,
} from '../../packages/reknew/src/runtime/react/use-loader-data';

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
});
