import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { ingestInitialCache } from '../../packages/reknew/src/runtime/client-entry';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import { Link, RouterRoot, useRouter } from '../../packages/reknew/src/runtime/react/router';
import { useAction } from '../../packages/reknew/src/runtime/react/use-action';
import { handlePublicLoader } from '../../packages/reknew/src/server/handlers/public-loader';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import {
  createTag,
  invalidate,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { AnyServerLoader, RouteManifest } from '../../packages/reknew/src/types';
import { resetAllContextRenderers } from '../setup-integrity-gate';

interface ArticleItem {
  id: string;
  title: string;
  content: string;
  likes: number;
}

const MatrixArticleTag = createTag((postId: string) => `matrix-article:${postId}`);
const MatrixAllTag = createTag(() => 'matrix-articles-all');

const matrixDatabase: Record<string, ArticleItem> = {
  '1': {
    id: '1',
    title: 'Architecture of Reknew',
    content: 'Declarative server data separation and ETag cache negotiation.',
    likes: 100,
  },
  '2': {
    id: '2',
    title: 'Zero Loading Flash Navigation',
    content: 'Synchronous module and loader cache execution with zero tearing.',
    likes: 50,
  },
};

const matrixArticleLoader = serverLoader(
  async ({ postId }: { postId: string }) => {
    const item = matrixDatabase[postId];
    if (!item) {
      throw new Error(`Article not found: ${postId}`);
    }
    return item;
  },
  {
    scope: 'public',
    schema: {
      parse: (val: unknown) => {
        if (!val || typeof val !== 'object' || !('postId' in val)) {
          throw new Error('Invalid postId');
        }
        return val as { postId: string };
      },
    },
    cacheTag: ({ postId }: { postId: string }) => [MatrixArticleTag(postId), MatrixAllTag()],
    serverStaleTime: 300_000,
    staleTime: 30_000,
  },
);

const matrixLikeAction = serverAction(
  async ({ postId }: { postId: string }) => {
    const item = matrixDatabase[postId];
    if (!item) {
      throw new Error(`Article not found: ${postId}`);
    }
    item.likes += 1;
    invalidate(MatrixArticleTag(postId));
    return { ok: true, likes: item.likes };
  },
  {
    schema: {
      parse: (val: unknown) => {
        if (!val || typeof val !== 'object' || !('postId' in val)) {
          throw new Error('Invalid action args');
        }
        return val as { postId: string };
      },
    },
  },
);

function ArticleDetailView({ postId }: { postId: string }) {
  const article = matrixArticleLoader.read({ postId });
  const { execute: onLike, isPending } = useAction(matrixLikeAction, {
    optimistic: (args, cache) => {
      const { postId: id } = args as { postId: string };
      cache.setData(matrixArticleLoader, { postId: id }, (prev) =>
        prev ? { ...prev, likes: prev.likes + 1 } : prev,
      );
    },
  });

  return (
    <article data-testid={`matrix-article-${postId}`}>
      <h1 data-testid="article-title">{article.title}</h1>
      <p data-testid="article-content">{article.content}</p>
      <button
        type="button"
        data-testid="like-button"
        disabled={isPending}
        onClick={() => {
          void onLike({ postId }).catch(() => {});
        }}
      >
        Likes: {article.likes}
      </button>
    </article>
  );
}

function MatrixNavigationBar() {
  const { pathname } = useRouter();
  return (
    <nav data-testid="matrix-nav">
      <span data-testid="current-pathname">{pathname}</span>
      <Link to="/posts/1" prefetch="intent">
        Article 1
      </Link>
      <Link to="/posts/2" prefetch="intent">
        Article 2
      </Link>
    </nav>
  );
}

function MatrixRouteLoading() {
  return <div data-testid="route-loading">Loading route transition...</div>;
}

const matrixManifest: RouteManifest = {
  routes: [
    {
      id: 'matrix-post-1',
      pattern: '^/posts/1$',
      component: () => <ArticleDetailView postId="1" />,
      loaders: [matrixArticleLoader as unknown as AnyServerLoader],
    },
    {
      id: 'matrix-post-2',
      pattern: '^/posts/2$',
      component: () => <ArticleDetailView postId="2" />,
      loaders: [matrixArticleLoader as unknown as AnyServerLoader],
    },
  ],
  match: (pathname: string) => {
    if (pathname === '/posts/1') {
      return {
        id: 'matrix-post-1',
        pattern: '^/posts/1$',
        params: { postId: '1' },
        component: () => <ArticleDetailView postId="1" />,
        loaders: [matrixArticleLoader as unknown as AnyServerLoader],
      };
    }
    if (pathname === '/posts/2') {
      return {
        id: 'matrix-post-2',
        pattern: '^/posts/2$',
        params: { postId: '2' },
        component: () => <ArticleDetailView postId="2" />,
        loaders: [matrixArticleLoader as unknown as AnyServerLoader],
      };
    }
    return null;
  },
};

describe('Navigation & Cache Lifecycle Matrix E2E Test Suite', () => {
  beforeEach(() => {
    matrixDatabase['1'] = {
      id: '1',
      title: 'Architecture of Reknew',
      content: 'Declarative server data separation and ETag cache negotiation.',
      likes: 100,
    };
    matrixDatabase['2'] = {
      id: '2',
      title: 'Zero Loading Flash Navigation',
      content: 'Synchronous module and loader cache execution with zero tearing.',
      likes: 50,
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('executes full lifecycle matrix from Hard SSR load to SWR and 304 Touch with 0 loading flashes on cache hits', async () => {
    let loadingFlashCount = 0;
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node instanceof HTMLElement) {
            if (node.getAttribute('data-testid') === 'route-loading') {
              loadingFlashCount++;
            } else if (node.querySelector('[data-testid="route-loading"]')) {
              loadingFlashCount++;
            }
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    const serverCache = createServerMemoryCache({ maxMemoryBytes: 1024 * 1024 });
    const ssrReq = new Request('http://localhost:3000/posts/1', {
      headers: { accept: 'text/html' },
    });

    const ssrRes = await handleSsr(ssrReq, {
      manifest: matrixManifest,
      serverMemoryCache: serverCache,
    });

    expect(ssrRes.status).toBe(200);
    const ssrHtml = await ssrRes.text();
    resetAllContextRenderers();
    expect(ssrHtml).toContain('Architecture of Reknew');
    expect(ssrHtml).toContain('Likes: ');
    expect(ssrHtml).toContain('100');
    expect(ssrHtml).toContain('id="__REKNEW_CACHE__"');

    const cacheScriptMatch = ssrHtml.match(
      /<script [^>]*id="__REKNEW_CACHE__"[^>]*>([\s\S]*?)<\/script>/,
    );
    expect(cacheScriptMatch).not.toBeNull();
    const serverSerializedCache = JSON.parse(cacheScriptMatch?.[1] ?? '{}') as Record<
      string,
      { data: unknown; etag?: string; tags?: string[]; serverRemainingTtlMs?: number }
    >;

    const clientCache = createDataCache({
      fetcher: async (_loaderId, rawArgs) => {
        const { postId } = (rawArgs ?? {}) as { postId?: string };
        const item = postId ? matrixDatabase[postId] : undefined;
        if (!item || !postId) {
          throw new Error(`Item not found for ${postId}`);
        }
        return {
          status: 200,
          data: item,
          etag: `W/"matrix-${postId}-rev"`,
          tags: [MatrixArticleTag(postId), MatrixAllTag()],
          serverRemainingTtlMs: 300_000,
        };
      },
    });
    const scriptEl = document.createElement('script');
    scriptEl.id = '__REKNEW_CACHE__';
    scriptEl.type = 'application/json';
    scriptEl.textContent = JSON.stringify(serverSerializedCache);
    document.body.appendChild(scriptEl);

    ingestInitialCache(clientCache, document);
    document.body.removeChild(scriptEl);

    const initialEntry = clientCache.getEntry(matrixArticleLoader, { postId: '1' });
    expect(initialEntry).toBeDefined();
    expect(initialEntry?.baseData).toEqual(matrixDatabase['1']);
    expect(initialEntry?.etag).toMatch(/^W\/"/);

    await act(async () => {
      render(
        <DataCacheProvider cache={clientCache}>
          <RouterRoot
            manifest={matrixManifest}
            initialPath="/posts/1"
            loadingComponent={MatrixRouteLoading}
          >
            <MatrixNavigationBar />
          </RouterRoot>
        </DataCacheProvider>,
      );
    });

    expect(screen.getByTestId('article-title').textContent).toBe('Architecture of Reknew');
    expect(screen.getByTestId('like-button').textContent).toBe('Likes: 100');
    expect(loadingFlashCount).toBe(0);

    const post2LoaderUrl = `http://localhost:3000/_reknew/loader/${encodeURIComponent(matrixArticleLoader.id)}?args=${encodeURIComponent(JSON.stringify({ postId: '2' }))}`;
    const prefetchRes = await handlePublicLoader(new Request(post2LoaderUrl), {
      loaders: { [matrixArticleLoader.id]: matrixArticleLoader as unknown as AnyServerLoader },
      memoryCache: serverCache,
    });
    expect(prefetchRes.status).toBe(200);
    const prefetchJson = (await prefetchRes.json()) as {
      data: ArticleItem;
      etag: string;
      tags: string[];
      serverStaleTime: number;
    };

    clientCache.setEntryData(
      clientCache.getMemoizedKey(matrixArticleLoader.id, { postId: '2' }),
      prefetchJson.data,
      {
        etag: prefetchJson.etag,
        tags: prefetchJson.tags,
        serverRemainingTtlMs: prefetchJson.serverStaleTime,
        staleTime: 30_000,
      },
    );

    const cachedPost2 = clientCache.getData(matrixArticleLoader, { postId: '2' });
    expect(cachedPost2).toBeDefined();
    expect(cachedPost2?.title).toBe('Zero Loading Flash Navigation');

    const flashesBeforeNav1 = loadingFlashCount;

    await act(async () => {
      fireEvent.click(screen.getByText('Article 2'));
    });

    expect(screen.getByTestId('current-pathname').textContent).toBe('/posts/2');
    expect(screen.getByTestId('article-title').textContent).toBe('Zero Loading Flash Navigation');
    expect(screen.getByTestId('like-button').textContent).toBe('Likes: 50');
    expect(loadingFlashCount - flashesBeforeNav1).toBe(0);

    const flashesBeforeNav2 = loadingFlashCount;

    await act(async () => {
      fireEvent.click(screen.getByText('Article 1'));
    });

    expect(screen.getByTestId('current-pathname').textContent).toBe('/posts/1');
    expect(screen.getByTestId('article-title').textContent).toBe('Architecture of Reknew');
    expect(loadingFlashCount - flashesBeforeNav2).toBe(0);

    await act(async () => {
      fireEvent.click(screen.getByTestId('like-button'));
    });

    expect(screen.getByTestId('like-button').textContent).toBe('Likes: 100');

    await act(async () => {
      clientCache.applyActionSuccess(
        {
          [`${matrixArticleLoader.id}:{"postId":"1"}`]: {
            data: { ...matrixDatabase['1'], likes: 101 },
            etag: 'W/"matrix-1-likes-101"',
          },
        },
        [MatrixArticleTag('1')],
      );
    });

    expect(screen.getByTestId('like-button').textContent).toBe('Likes: 101');

    const flashesBeforeNav3 = loadingFlashCount;

    await act(async () => {
      fireEvent.click(screen.getByText('Article 2'));
    });

    expect(screen.getByTestId('current-pathname').textContent).toBe('/posts/2');
    expect(loadingFlashCount - flashesBeforeNav3).toBe(0);

    const post1Entry = clientCache.getEntry(matrixArticleLoader, { postId: '1' });
    if (post1Entry) {
      post1Entry.staleAt = 0;
    }

    const flashesBeforeNav4 = loadingFlashCount;

    await act(async () => {
      fireEvent.click(screen.getByText('Article 1'));
    });

    expect(screen.getByTestId('current-pathname').textContent).toBe('/posts/1');
    expect(screen.getByTestId('article-title').textContent).toBe('Architecture of Reknew');
    expect(screen.getByTestId('like-button').textContent).toBe('Likes: 101');
    expect(loadingFlashCount - flashesBeforeNav4).toBe(0);

    const conditionalReq = new Request(post2LoaderUrl, {
      headers: { 'If-None-Match': prefetchJson.etag },
    });
    const conditionalRes = await handlePublicLoader(conditionalReq, {
      loaders: { [matrixArticleLoader.id]: matrixArticleLoader as unknown as AnyServerLoader },
      memoryCache: serverCache,
    });

    expect(conditionalRes.status).toBe(304);
    expect(conditionalRes.headers.get('ETag')).toBe(prefetchJson.etag);

    const post2Key = clientCache.getMemoizedKey(matrixArticleLoader.id, { postId: '2' });
    const post2EntryBefore = clientCache.getEntry(matrixArticleLoader, { postId: '2' });
    const staleAtBefore = post2EntryBefore?.staleAt ?? 0;

    clientCache.touchEntry(post2Key, 30_000);

    const post2EntryAfter = clientCache.getEntry(matrixArticleLoader, { postId: '2' });
    expect(post2EntryAfter?.staleAt).toBeGreaterThan(staleAtBefore);

    expect(loadingFlashCount).toBe(0);

    observer.disconnect();
  });
});
