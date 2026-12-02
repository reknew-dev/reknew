import { describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import type { LoaderClientProxy } from '../../packages/reknew/src/types';

describe('DataCache revision token lifecycle', () => {
  it('stores and retrieves revision token for matching tags within TTL window', () => {
    const cache = createDataCache();

    cache.addRevisionToken('token-123.guest.abc', ['posts-list', 'article:1'], Date.now() + 15_000);

    const tokenForArticle = cache.getRevisionTokenForTags(['article:1']);
    expect(tokenForArticle).toBe('token-123.guest.abc');

    const tokenForPosts = cache.getRevisionTokenForTags(['posts-list']);
    expect(tokenForPosts).toBe('token-123.guest.abc');

    const tokenForOther = cache.getRevisionTokenForTags(['unrelated-tag']);
    expect(tokenForOther).toBeUndefined();
  });

  it('automatically purges expired revision tokens on lookup', () => {
    const cache = createDataCache();

    cache.addRevisionToken('expired-token.guest.xyz', ['posts-list'], Date.now() - 100);

    const token = cache.getRevisionTokenForTags(['posts-list']);
    expect(token).toBeUndefined();
  });

  it('records rev token automatically via applyActionSuccess', () => {
    const cache = createDataCache();

    cache.applyActionSuccess({}, ['article:99'], 'rev-token-99.guest.sig');

    const token = cache.getRevisionTokenForTags(['article:99']);
    expect(token).toBe('rev-token-99.guest.sig');
  });

  it('passes rev token to fetcher for public loaders with matching tags', async () => {
    const fetcherCalls: Array<{ loaderId: string; opts: { rev?: string } }> = [];
    const cache = createDataCache({
      fetcher: async (loaderId, _args, opts) => {
        fetcherCalls.push({ loaderId, opts });
        return {
          status: 200,
          data: { title: 'Fresh Post' },
          tags: ['post:1'],
          etag: 'W/"fresh"',
        };
      },
    });

    cache.addRevisionToken('rev-p1.guest.hmac', ['post:1'], Date.now() + 15_000);

    const loaderProxy = {
      id: 'loader_post',
      name: 'postLoader',
      scope: 'public' as const,
      options: {
        scope: 'public' as const,
        cacheTag: ({ id }: { id: string }) => [`post:${id}`],
      },
      read: vi.fn(),
    } as unknown as LoaderClientProxy<unknown, { title: string }>;

    const key = cache.getMemoizedKey(loaderProxy.id, { id: '1' });
    await cache.getOrCreatePromise(loaderProxy, { id: '1' }, key);

    expect(fetcherCalls.length).toBe(1);
    expect(fetcherCalls[0]?.opts.rev).toBe('rev-p1.guest.hmac');
  });
});
