import { describe, expect, it } from 'vitest';
import {
  createTag,
  handleAction,
  handleSsr,
  invalidate,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server';
import { formatDebugLog } from '../../packages/reknew/src/server/debug-logger';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type {
  AnyServerLoader,
  DebugActionLogEvent,
  DebugLogEvent,
  DebugSsrLogEvent,
  RouteManifest,
} from '../../packages/reknew/src/types';

describe('SSR and Action debug logging integration', () => {
  it('emits SSR:STATIC debug log event for pure public route on MISS and HIT', async () => {
    const memoryCache = createServerMemoryCache();
    const logs: DebugLogEvent[] = [];
    const onLog = (event: DebugLogEvent) => {
      logs.push(event);
    };

    const PostTag = createTag((args: { id: string }) => `post:${args.id}`);
    const postDetailLoader = serverLoader(
      async (args: { id: string }) => ({ id: args.id, title: `Post ${args.id}` }),
      {
        id: 'postDetailLoader',
        scope: 'public',
        serverStaleTime: 300_000,
        cacheTag: (args) => [PostTag(args)],
      },
    );

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'posts_[id]',
          pattern: '^/posts/([^/]+)$',
          component: () => <div>Post</div>,
          loaders: [postDetailLoader as unknown as AnyServerLoader],
        },
      ],
      match: (pathname) => {
        if (pathname === '/posts/1') {
          return {
            id: 'posts_[id]',
            pattern: '^/posts/([^/]+)$',
            params: { id: '1' },
            component: () => <div>Post 1</div>,
            loaders: [postDetailLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const req1 = new Request('http://localhost/posts/1', {
      headers: { accept: 'text/html' },
    });
    const res1 = await handleSsr(req1, {
      manifest,
      serverMemoryCache: memoryCache,
      debug: true,
      onLog,
    });
    expect(res1.status).toBe(200);

    expect(logs.length).toBe(1);
    const ssrMiss = logs[0] as DebugSsrLogEvent;
    expect(ssrMiss.kind).toBe('ssr');
    expect(ssrMiss.mode).toBe('STATIC');
    expect(ssrMiss.path).toBe('/posts/1');
    expect(ssrMiss.status).toBe('MISS');
    expect(ssrMiss.ttlSeconds).toBe(300);
    expect(ssrMiss.loaders?.length).toBe(1);
    expect(ssrMiss.loaders?.[0]?.status).toBe('MISS');
    expect(ssrMiss.loaders?.[0]?.name).toBe('postDetailLoader');
    expect(ssrMiss.loaders?.[0]?.args).toEqual({ id: '1' });
    expect(ssrMiss.loaders?.[0]?.tags).toEqual(['post:1']);

    const formattedMiss = formatDebugLog(ssrMiss);
    expect(formattedMiss).toContain('[SSR:STATIC] /posts/1 | MISS');
    expect(formattedMiss).toContain('└─ [public] postDetailLoader({"id":"1"}) | MISS');

    const req2 = new Request('http://localhost/posts/1', {
      headers: { accept: 'text/html' },
    });
    const res2 = await handleSsr(req2, {
      manifest,
      serverMemoryCache: memoryCache,
      debug: true,
      onLog,
    });
    expect(res2.status).toBe(200);

    expect(logs.length).toBe(2);
    const ssrHit = logs[1] as DebugSsrLogEvent;
    expect(ssrHit.status).toBe('HIT');
    expect(ssrHit.loaders?.[0]?.status).toBe('HIT');

    const formattedHit = formatDebugLog(ssrHit);
    expect(formattedHit).toContain('[SSR:STATIC] /posts/1 | HIT');
    expect(formattedHit).toContain('└─ [public] postDetailLoader({"id":"1"}) | HIT');
  });

  it('emits SSR:HYBRID debug log event for mixed public/private route', async () => {
    const memoryCache = createServerMemoryCache();
    const logs: DebugLogEvent[] = [];
    const onLog = (event: DebugLogEvent) => {
      logs.push(event);
    };

    const pubLoader = serverLoader(async () => ({ items: ['a', 'b'] }), {
      id: 'pubLoader',
      scope: 'public',
      serverStaleTime: 600,
    });
    const privLoader = serverLoader(async () => ({ user: 'alice' }), {
      id: 'privLoader',
      scope: 'private',
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/mixed') {
          return {
            id: 'mixed',
            pattern: '^/mixed$',
            params: {},
            component: () => <div>Mixed</div>,
            loaders: [
              pubLoader as unknown as AnyServerLoader,
              privLoader as unknown as AnyServerLoader,
            ],
          };
        }
        return null;
      },
    };

    const req = new Request('http://localhost/mixed', {
      headers: { accept: 'text/html' },
    });
    const res = await handleSsr(req, {
      manifest,
      serverMemoryCache: memoryCache,
      debug: true,
      onLog,
    });
    expect(res.status).toBe(200);
    await res.text();

    expect(logs.length).toBe(1);
    const hybridLog = logs[0] as DebugSsrLogEvent;
    expect(hybridLog.mode).toBe('HYBRID');
    expect(hybridLog.shellStatus).toBe('MISS');
    expect(hybridLog.loaders?.length).toBe(2);
    expect(hybridLog.loaders?.[0]?.scope).toBe('public');
    expect(hybridLog.loaders?.[1]?.scope).toBe('private');

    const formatted = formatDebugLog(hybridLog);
    expect(formatted).toContain('[SSR:HYBRID] /mixed | shell: MISS');
    expect(formatted).toContain('├─ [public] pubLoader()');
    expect(formatted).toContain('└─ [private] privLoader()');
  });

  it('emits SSR:DYNAMIC debug log event for pure private route', async () => {
    const logs: DebugLogEvent[] = [];
    const onLog = (event: DebugLogEvent) => {
      logs.push(event);
    };

    const privLoader = serverLoader(async () => ({ secret: 123 }), {
      id: 'privLoader',
      scope: 'private',
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/private-only') {
          return {
            id: 'private_only',
            pattern: '^/private-only$',
            params: {},
            component: () => <div>Private Only</div>,
            loaders: [privLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const req = new Request('http://localhost/private-only', {
      headers: { accept: 'text/html' },
    });
    const res = await handleSsr(req, {
      manifest,
      debug: true,
      onLog,
    });
    expect(res.status).toBe(200);
    await res.text();

    expect(logs.length).toBe(1);
    const dynamicLog = logs[0] as DebugSsrLogEvent;
    expect(dynamicLog.mode).toBe('DYNAMIC');
    expect(dynamicLog.path).toBe('/private-only');
    expect(dynamicLog.loaders?.[0]?.scope).toBe('private');

    const formatted = formatDebugLog(dynamicLog);
    expect(formatted).toContain('[SSR:DYNAMIC] /private-only');
  });

  it('emits Action debug log event on action execution with invalidate and loaders', async () => {
    const logs: DebugLogEvent[] = [];
    const onLog = (event: DebugLogEvent) => {
      logs.push(event);
    };

    const CartItemsTag = createTag(() => 'cart-items');
    const cartLoader = serverLoader(async () => ({ items: [] }), {
      id: 'cartLoader',
      scope: 'private',
      cacheTag: () => [CartItemsTag()],
    });

    const addToCartAction = serverAction(
      async (args: { productId: string }) => {
        invalidate('cart-items');
        return { success: true, added: args.productId };
      },
      {
        id: 'addToCartAction',
      },
    );

    const actionRequest = new Request('http://localhost/_reknew/action/addToCartAction', {
      method: 'POST',
      headers: {
        'x-reknew-request': '1',
        origin: 'http://localhost',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        args: { productId: 'item_100' },
        activeLoaders: [
          {
            loaderId: cartLoader.id,
            args: {},
          },
        ],
      }),
    });

    const res = await handleAction(actionRequest, {
      actions: { [addToCartAction.id]: addToCartAction },
      loaders: { [cartLoader.id]: cartLoader },
      debug: true,
      onLog,
    });

    expect(res.status).toBe(200);
    expect(logs.length).toBe(1);
    const actionLog = logs[0] as DebugActionLogEvent;
    expect(actionLog.kind).toBe('action');
    expect(actionLog.name).toBe('addToCartAction');
    expect(actionLog.args).toEqual({ productId: 'item_100' });
    expect(actionLog.invalidate).toEqual(['cart-items']);
    expect(actionLog.loaders?.length).toBe(1);
    expect(actionLog.loaders?.[0]?.name).toBe('cartLoader');

    const formatted = formatDebugLog(actionLog);
    expect(formatted).toContain('[Action] addToCartAction({"productId":"item_100"})');
    expect(formatted).toContain('├─ invalidate : [cart-items]');
    expect(formatted).toContain('└─ loaders    :');
  });
});
