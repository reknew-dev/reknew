import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  articleLoader,
  likeArticleAction,
  mockDb,
} from '../../examples/basic-blog/src/entities/article/model/article.server';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { ingestInitialCache } from '../../packages/reknew/src/runtime/client-entry';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import { Link, RouterRoot, useRouter } from '../../packages/reknew/src/runtime/react/router';
import { useAction } from '../../packages/reknew/src/runtime/react/use-action';
import { handlePublicLoader } from '../../packages/reknew/src/server/handlers/public-loader';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import type { AnyServerLoader, RouteManifest } from '../../packages/reknew/src/types';

function PostDetailView({ postId }: { postId: string }) {
  const post = articleLoader.read({ postId });
  const { execute: onLike, isPending } = useAction(likeArticleAction, {
    optimistic: (args, cache) => {
      const { postId: id } = args as { postId: string };
      const fallback = mockDb[id] ?? {
        id,
        title: '',
        contentHtml: '',
        likeCount: 0,
      };
      cache.setData(articleLoader, { postId: id }, (prev) =>
        prev ? { ...prev, likeCount: prev.likeCount + 1 } : fallback,
      );
    },
  });

  return (
    <article data-testid="e2e-post-detail">
      <h1 data-testid="post-title">{post.title}</h1>
      <div data-testid="post-content">{post.contentHtml}</div>
      <button
        type="button"
        data-testid="like-btn"
        disabled={isPending}
        onClick={() => {
          void onLike({ postId }).catch(() => {});
        }}
      >
        Like ({post.likeCount})
      </button>
    </article>
  );
}

function BlogNav() {
  const { pathname } = useRouter();
  return (
    <nav data-testid="nav">
      <span data-testid="current-path">Current: {pathname}</span>
      <Link to="/posts/1">Post 1</Link>
      <Link to="/posts/2">Post 2</Link>
    </nav>
  );
}

const basicBlogManifest: RouteManifest = {
  routes: [
    {
      id: 'post-1',
      pattern: '^/posts/1$',
      component: () => <PostDetailView postId="1" />,
      loaders: [articleLoader as unknown as AnyServerLoader],
    },
    {
      id: 'post-2',
      pattern: '^/posts/2$',
      component: () => <PostDetailView postId="2" />,
      loaders: [articleLoader as unknown as AnyServerLoader],
    },
  ],
  match: (pathname: string) => {
    if (pathname === '/posts/1') {
      return {
        id: 'post-1',
        pattern: '^/posts/1$',
        params: { postId: '1' },
        component: () => <PostDetailView postId="1" />,
        loaders: [articleLoader as unknown as AnyServerLoader],
      };
    }
    if (pathname === '/posts/2') {
      return {
        id: 'post-2',
        pattern: '^/posts/2$',
        params: { postId: '2' },
        component: () => <PostDetailView postId="2" />,
        loaders: [articleLoader as unknown as AnyServerLoader],
      };
    }
    return null;
  },
};

describe('E2E Integration: Basic Blog Lifecycle', () => {
  beforeEach(() => {
    mockDb['1'] = {
      id: '1',
      title: 'Welcome to Reknew',
      contentHtml: '<p>Reknew is a React 19 meta-framework.</p>',
      likeCount: 42,
    };
    mockDb['2'] = {
      id: '2',
      title: 'ETag Cache Negotiation',
      contentHtml: '<p>Fast 304 responses keep your app snappy.</p>',
      likeCount: 15,
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('Step 1: Hard Load SSR renders complete HTML and serializes cache', async () => {
    const request = new Request('http://localhost:3000/posts/1', {
      headers: { Accept: 'text/html' },
    });

    const response = await handleSsr(request, {
      manifest: basicBlogManifest,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');

    const html = await response.text();
    expect(html).toContain('Welcome to Reknew');
    expect(html).toContain('42');
    expect(html).toContain('id="__REKNEW_CACHE__"');
  });

  it('Step 2: Hydrates client cache from server snapshot without re-fetching', () => {
    const cache = createDataCache();
    const serverPayload = {
      [`${articleLoader.id}:{"postId":"1"}`]: {
        data: mockDb['1'],
        etag: 'W/"initial-post-1"',
        scope: 'public' as const,
      },
    };

    const script = document.createElement('script');
    script.id = '__REKNEW_CACHE__';
    script.type = 'application/json';
    script.textContent = JSON.stringify(serverPayload);
    document.body.appendChild(script);

    ingestInitialCache(cache, document);

    const cachedData = cache.getData(articleLoader, { postId: '1' });
    const cachedEntry = cache.getEntry(articleLoader, { postId: '1' });
    expect(cachedData).toEqual(mockDb['1']);
    expect(cachedEntry?.etag).toBe('W/"initial-post-1"');

    document.body.removeChild(script);
  });

  it('Step 3: Weak ETag 304 negotiation returns 304 for unchanged data', async () => {
    const loaderUrl = `http://localhost:3000/_reknew/loader/${encodeURIComponent(articleLoader.id)}?args=${encodeURIComponent(JSON.stringify({ postId: '1' }))}`;
    const initialReq = new Request(loaderUrl);
    const initialRes = await handlePublicLoader(initialReq, {
      loaders: { [articleLoader.id]: articleLoader as unknown as AnyServerLoader },
    });
    expect(initialRes.status).toBe(200);

    const etag = initialRes.headers.get('ETag');
    expect(etag).not.toBeNull();

    const conditionalReq = new Request(loaderUrl, {
      headers: { 'If-None-Match': etag as string },
    });

    const conditionalRes = await handlePublicLoader(conditionalReq, {
      loaders: { [articleLoader.id]: articleLoader as unknown as AnyServerLoader },
    });
    expect(conditionalRes.status).toBe(304);
    expect(conditionalRes.headers.get('ETag')).toBe(etag);
  });

  it('Step 4: Soft Navigation and useAction optimistic update lifecycle', async () => {
    const cache = createDataCache();
    cache.setData(articleLoader, { postId: '1' }, () => mockDb['1']);
    cache.setData(articleLoader, { postId: '2' }, () => mockDb['2']);

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={basicBlogManifest} initialPath="/posts/1">
          <BlogNav />
        </RouterRoot>
      </DataCacheProvider>,
    );

    expect(screen.getByTestId('post-title').textContent).toBe('Welcome to Reknew');
    expect(screen.getByTestId('like-btn').textContent).toContain('42');

    const likeButton = screen.getByTestId('like-btn');
    fireEvent.click(likeButton);

    expect(screen.getByTestId('like-btn').textContent).toContain('43');

    const post2Link = screen.getByText('Post 2');
    fireEvent.click(post2Link);

    expect(screen.getByTestId('post-title').textContent).toBe('ETag Cache Negotiation');
    expect(screen.getByTestId('like-btn').textContent).toContain('15');
  });

  it('Step 5: useAction optimistic update rolls back to baseData when action fails', async () => {
    const cache = createDataCache();
    cache.setData(articleLoader, { postId: '1' }, () => mockDb['1']);

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={basicBlogManifest} initialPath="/posts/1">
          <BlogNav />
        </RouterRoot>
      </DataCacheProvider>,
    );

    expect(screen.getByTestId('like-btn').textContent).toContain('42');

    delete mockDb['1'];

    await act(async () => {
      fireEvent.click(screen.getByTestId('like-btn'));
    });

    expect(screen.getByTestId('like-btn').textContent).toContain('42');
  });
});
