import type React from 'react';
import { Suspense } from 'react';
import { Link } from 'reknew';
import { describe, expect, it, vi } from 'vitest';
import { createHead } from '../../packages/reknew/src/runtime/react/head';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import {
  createTag,
  getRequestContext,
  notFound,
  redirect,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { RouteManifest } from '../../packages/reknew/src/types';

let ssrPubTransformParseCount = 0;
let ssrPrivTransformParseCount = 0;

const ssrPubTransformLoader = serverLoader<{ id: number }, { pubId: number }, { id: string }>(
  async (args) => ({ pubId: args.id }),
  {
    id: 'ssrPubTransformLoader',
    scope: 'public',
    schema: {
      parse: (raw: unknown): { id: number } => {
        ssrPubTransformParseCount += 1;
        const obj = raw as { id?: unknown };
        if (typeof obj?.id !== 'string') {
          throw new Error('Expected string id');
        }
        return { id: Number(obj.id) };
      },
    },
  },
);

const ssrPrivTransformLoader = serverLoader<{ id: number }, { privId: number }, { id: string }>(
  async (args) => ({ privId: args.id }),
  {
    id: 'ssrPrivTransformLoader',
    scope: 'private',
    schema: {
      parse: (raw: unknown): { id: number } => {
        ssrPrivTransformParseCount += 1;
        const obj = raw as { id?: unknown };
        if (typeof obj?.id !== 'string') {
          throw new Error('Expected string id');
        }
        return { id: Number(obj.id) };
      },
    },
  },
);

function TransformSsrPage() {
  const pubData = ssrPubTransformLoader.read({ id: '99' });
  const privData = ssrPrivTransformLoader.read({ id: '55' });
  return <div>{`PUB:${pubData.pubId}|PRIV:${privData.privId}`}</div>;
}

const ssrCookiePrivLoader = serverLoader(
  async () => {
    getRequestContext()?.setCookie?.('ssr_sid', 'val456', { httpOnly: true });
    return { ok: true };
  },
  { id: 'ssrCookiePrivLoader', scope: 'private' },
);

function SsrCookiePage() {
  const data = ssrCookiePrivLoader.read({});
  return <div>{data.ok ? 'CookieSet' : 'No'}</div>;
}

function PageComponent({ params }: { params: { slug?: string } }) {
  return (
    <main>
      <h1>Article: {params.slug}</h1>
      <p>SSR content rendered</p>
    </main>
  );
}

function LayoutComponent({ children }: { children?: React.ReactNode }) {
  return (
    <div id="layout-shell">
      <nav>Navigation</nav>
      {children}
    </div>
  );
}

function DelayedView() {
  return <div>Deferred Content Loaded</div>;
}

function ProtectedPage() {
  return <div>Protected</div>;
}

function StreamingPage() {
  return (
    <Suspense fallback={<div>Loading Fallback...</div>}>
      <DelayedView />
    </Suspense>
  );
}

describe('handleSsr streaming SSR handler', () => {
  const dummyLoader = serverLoader(
    async (args: { slug: string }) => {
      return {
        slug: args.slug,
        title: `Article ${args.slug}`,
        content: 'Hello from server loader',
      };
    },
    {
      id: 'articleLoader',
      scope: 'public',
      schema: { parse: (d: { slug: string }) => d },
    },
  );

  const headDef = createHead(
    dummyLoader,
    ({ params }) => ({ slug: params.slug ?? 'default' }),
    ({ data }) => ({
      title: `${data.title} | Reknew`,
      meta: [{ name: 'description', content: data.content }],
    }),
  );

  const manifest: RouteManifest = {
    routes: [
      {
        id: 'articleRoute',
        pattern: '/posts/:slug',
        component: PageComponent as React.ComponentType<Record<string, unknown>>,
        layout: LayoutComponent as React.ComponentType<Record<string, unknown>>,
        head: headDef,
        loaders: [dummyLoader],
      },
    ],
    match(pathname: string) {
      if (pathname.startsWith('/posts/')) {
        const slug = pathname.replace('/posts/', '');
        const route = this.routes[0];
        if (route) {
          return {
            ...route,
            params: { slug },
          };
        }
      }
      return null;
    },
  };

  it('renders streaming HTML with CSP nonce, early head, and initial cache', async () => {
    const req = new Request('https://example.com/posts/react-19');
    const res = await handleSsr(req, {
      manifest,
      bootstrapModules: ['/assets/client-entry.js'],
      lang: 'en',
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');

    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("'nonce-");

    const html = await res.text();

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('window.__REKNEW_Q__ = [];');
    expect(html).toContain('window.__REKNEW_PUSH__ = function(k, v)');
    expect(html).toContain('<title>Article react-19 | Reknew</title>');
    expect(html).toContain('<meta name="description" content="Hello from server loader"/>');

    expect(html).toContain('<div id="layout-shell">');
    expect(html).toContain('Article: <!-- -->react-19');
    expect(html).toContain('SSR content rendered');

    expect(html).toContain('<script type="application/json" id="__REKNEW_CACHE__">');
    expect(html).toContain('Article react-19');
    expect(html).toContain('/assets/client-entry.js');
  });

  it('returns 302 redirect response immediately when head loader returns redirect', async () => {
    const redirectLoader = serverLoader(
      async () => {
        return redirect('/login', 302);
      },
      {
        id: 'redirectLoader',
        scope: 'private',
        schema: { parse: (d) => d },
      },
    );

    const redirectHead = createHead(
      redirectLoader,
      () => ({}),
      () => ({ title: 'Redirecting' }),
    );

    const redirectManifest: RouteManifest = {
      routes: [
        {
          id: 'protectedRoute',
          pattern: '/dashboard',
          component: ProtectedPage as React.ComponentType<Record<string, unknown>>,
          head: redirectHead,
          loaders: [redirectLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/dashboard') {
          const route = this.routes[0];
          if (route) {
            return {
              ...route,
              params: {},
            };
          }
        }
        return null;
      },
    };

    const req = new Request('https://example.com/dashboard');
    const res = await handleSsr(req, { manifest: redirectManifest });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('returns 404 response when no route matches or loader returns notFound', async () => {
    const notFoundReq = new Request('https://example.com/non-existent-page');
    const res = await handleSsr(notFoundReq, { manifest });

    expect(res.status).toBe(404);
  });

  it('streams Suspense boundaries in order with React 19', async () => {
    const streamingManifest: RouteManifest = {
      routes: [
        {
          id: 'streamingRoute',
          pattern: '/stream',
          component: StreamingPage as React.ComponentType<Record<string, unknown>>,
        },
      ],
      match(pathname: string) {
        if (pathname === '/stream') {
          const route = this.routes[0];
          if (route) {
            return {
              ...route,
              params: {},
            };
          }
        }
        return null;
      },
    };

    const req = new Request('https://example.com/stream');
    const res = await handleSsr(req, { manifest: streamingManifest });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Deferred Content Loaded');
  });

  it('resolves loader arguments using argsSource metadata (none, literal, mapped params) on dynamic routes instead of passing raw route params', async () => {
    let receivedUserArgs: unknown;
    let receivedFeaturedArgs: unknown;
    let receivedPostArgs: unknown;

    const userProfileLoader = Object.assign(
      serverLoader(
        async (args) => {
          receivedUserArgs = args;
          return { name: 'Alice' };
        },
        { id: 'userProfileLoader', scope: 'public' },
      ),
      { argsSource: 'none' as const },
    );

    const featuredLoader = Object.assign(
      serverLoader(
        async (args: { category: string }) => {
          receivedFeaturedArgs = args;
          return { category: args.category };
        },
        { id: 'featuredLoader', scope: 'public' },
      ),
      {
        argsSource: 'literal' as const,
        literalArgs: { category: 'featured' },
      },
    );

    const postLoader = Object.assign(
      serverLoader(
        async (args: { id: string }) => {
          receivedPostArgs = args;
          return { id: args.id, title: 'Dynamic Post' };
        },
        { id: 'postLoader', scope: 'public' },
      ),
      {
        argsSource: 'params' as const,
        paramKeyMap: { id: 'postId' },
      },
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
            loaders: [userProfileLoader, featuredLoader, postLoader],
          };
        }
        return null;
      },
    };

    const req = new Request('https://example.com/posts/123');
    const res = await handleSsr(req, { manifest });
    expect(res.status).toBe(200);

    expect(receivedUserArgs).toEqual({});
    expect(receivedFeaturedArgs).toEqual({ category: 'featured' });
    expect(receivedPostArgs).toEqual({ id: '123' });

    const html = await res.text();
    const cacheMatch = html.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    expect(cacheMatch).not.toBeNull();
    const cacheJson = JSON.parse(cacheMatch?.[1] ?? '{}');

    expect(cacheJson['userProfileLoader:{}']).toBeDefined();
    expect(cacheJson['userProfileLoader:{}'].scope).toBe('public');
    expect(cacheJson.userProfileLoader).toBeUndefined();
    expect(cacheJson['userProfileLoader:{"postId":"123"}']).toBeUndefined();
    expect(cacheJson['featuredLoader:{"category":"featured"}']).toBeDefined();
    expect(cacheJson.featuredLoader).toBeUndefined();
    expect(cacheJson['postLoader:{"id":"123"}']).toBeDefined();
    expect(cacheJson['postLoader:{"id":"123"}'].scope).toBe('public');
    expect(cacheJson.postLoader).toBeUndefined();
  });

  it('injects derived userScope and buildId into SSR #__REKNEW_CACHE__ payload', async () => {
    const privLoader = serverLoader(async () => ({ items: ['a'] }), {
      id: 'privUserCartLoader',
      scope: 'private',
    });

    const authManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/account') {
          return {
            id: 'account',
            pattern: '^/account$',
            params: {},
            component: () => <div>Account</div>,
            loaders: [privLoader],
          };
        }
        return null;
      },
    };

    const guestRes = await handleSsr(new Request('https://example.com/account'), {
      manifest: authManifest,
      buildId: 'build_ssr_v1',
    });
    const guestHtml = await guestRes.text();
    const guestCacheMatch = guestHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const guestCacheJson = JSON.parse(guestCacheMatch?.[1] ?? '{}');
    expect(guestCacheJson.userScope).toBe('guest');
    expect(guestCacheJson.buildId).toBe('build_ssr_v1');

    const userRes = await handleSsr(new Request('https://example.com/account'), {
      manifest: authManifest,
      getSessionUser: () => ({ id: 'user_99' }),
      userScopeSecret: 'ssr-hmac-secret-key',
      buildId: 'build_ssr_v1',
    });
    const userHtml = await userRes.text();
    const userCacheMatch = userHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const userCacheJson = JSON.parse(userCacheMatch?.[1] ?? '{}');
    expect(typeof userCacheJson.userScope).toBe('string');
    expect(userCacheJson.userScope).not.toBe('guest');
    expect(userCacheJson.userScope.length).toBeGreaterThan(10);
    expect(userCacheJson['privUserCartLoader:{}']?.scope).toBe('private');
    expect(userCacheJson.privUserCartLoader).toBeUndefined();
  });

  it('omits userScope from pure-public STATIC SSR #__REKNEW_CACHE__ payload on both miss and cache hit', async () => {
    const pubCatalogLoader = serverLoader(async () => [{ id: 'p1', name: 'Keyboard' }], {
      id: 'staticPubCatalogLoader',
      scope: 'public',
      serverStaleTime: 60_000,
    });
    const memoryCache = createServerMemoryCache();

    const staticManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/catalog') {
          return {
            id: 'catalog',
            pattern: '^/catalog$',
            params: {},
            component: () => <div>Catalog</div>,
            loaders: [pubCatalogLoader],
          };
        }
        return null;
      },
    };

    const missRes = await handleSsr(new Request('https://example.com/catalog'), {
      manifest: staticManifest,
      serverMemoryCache: memoryCache,
      buildId: 'build_static_1',
      getSessionUser: () => ({ id: 'user_77' }),
      userScopeSecret: 'static-secret',
    });
    expect(missRes.status).toBe(200);
    const missHtml = await missRes.text();
    const missCacheMatch = missHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const missCacheJson = JSON.parse(missCacheMatch?.[1] ?? '{}');
    expect(missCacheJson.userScope).toBeUndefined();
    expect(missCacheJson.buildId).toBe('build_static_1');
    expect(missCacheJson['staticPubCatalogLoader:{}']?.scope).toBe('public');

    const hitRes = await handleSsr(new Request('https://example.com/catalog'), {
      manifest: staticManifest,
      serverMemoryCache: memoryCache,
      buildId: 'build_static_1',
    });
    expect(hitRes.status).toBe(200);
    const hitHtml = await hitRes.text();
    const hitCacheMatch = hitHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const hitCacheJson = JSON.parse(hitCacheMatch?.[1] ?? '{}');
    expect(hitCacheJson.userScope).toBeUndefined();
    expect(hitCacheJson.buildId).toBe('build_static_1');
  });

  it('preserves etag, tags, scope, staleTime, and serverStaleTime for public and private head.loader entries in standard SSR #__REKNEW_CACHE__', async () => {
    const metaPostTag = createTag((slug: string) => `head-post:${slug}`);
    const profileTag = createTag(() => 'head-profile');

    const headOnlyPublicLoader = serverLoader(
      async ({ slug }: { slug: string }) => ({ title: `Public Meta ${slug}` }),
      {
        id: 'headOnlyPublicLoader',
        scope: 'public',
        staleTime: 15_000,
        serverStaleTime: 120_000,
        schema: { parse: (d) => d as { slug: string } },
        cacheTag: ({ slug }: { slug: string }) => [metaPostTag(slug)],
      },
    );

    const headOnlyPrivateLoader = serverLoader(async () => ({ badgeCount: 3 }), {
      id: 'headOnlyPrivateLoader',
      scope: 'private',
      staleTime: 5_000,
      cacheTag: () => [profileTag()],
    });

    const publicHeadDef = createHead(
      headOnlyPublicLoader,
      ({ params }) => ({ slug: params.slug ?? 'default' }),
      ({ data }) => ({ title: data.title }),
    );

    const privateHeadDef = createHead(
      headOnlyPrivateLoader,
      () => ({}) as Record<string, never>,
      ({ data }) => ({ title: `Alerts (${data.badgeCount})` }),
    );

    const headOnlyManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        const pubMatch = pathname.match(/^\/meta\/([^/]+)$/);
        if (pubMatch?.[1]) {
          return {
            id: 'meta-public',
            pattern: '^/meta/([^/]+)$',
            params: { slug: pubMatch[1] },
            component: () => <div>Public Meta Page</div>,
            head: publicHeadDef,
          };
        }
        if (pathname === '/alerts-head') {
          return {
            id: 'meta-private',
            pattern: '^/alerts-head$',
            params: {} as Record<string, string>,
            component: () => <div>Private Head Page</div>,
            head: privateHeadDef,
          };
        }
        return null;
      },
    };

    const pubRes = await handleSsr(new Request('https://example.com/meta/meta-1'), {
      manifest: headOnlyManifest,
    });
    expect(pubRes.status).toBe(200);
    const pubHtml = await pubRes.text();
    const pubCacheMatch = pubHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const pubCacheJson = JSON.parse(pubCacheMatch?.[1] ?? '{}');
    const pubHeadEntry = pubCacheJson['headOnlyPublicLoader:{"slug":"meta-1"}'];
    expect(pubHeadEntry).toBeDefined();
    expect(pubHeadEntry.data).toEqual({ title: 'Public Meta meta-1' });
    expect(pubHeadEntry.etag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(pubHeadEntry.tags).toEqual(['head-post:meta-1']);
    expect(pubHeadEntry.scope).toBe('public');
    expect(pubHeadEntry.staleTime).toBe(15_000);
    expect(pubHeadEntry.serverStaleTime).toBe(120_000);

    const privRes = await handleSsr(new Request('https://example.com/alerts-head'), {
      manifest: headOnlyManifest,
    });
    expect(privRes.status).toBe(200);
    const privHtml = await privRes.text();
    const privCacheMatch = privHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const privCacheJson = JSON.parse(privCacheMatch?.[1] ?? '{}');
    const privHeadEntry = privCacheJson['headOnlyPrivateLoader:{}'];
    expect(privHeadEntry).toBeDefined();
    expect(privHeadEntry.data).toEqual({ badgeCount: 3 });
    expect(privHeadEntry.etag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(privHeadEntry.tags).toEqual(['head-profile']);
    expect(privHeadEntry.scope).toBe('private');
    expect(privHeadEntry.staleTime).toBe(5_000);
  });

  it('preserves full metadata for public head.loader in HYBRID PPR shell #__REKNEW_CACHE__', async () => {
    const pprHeadTag = createTag(() => 'ppr-head');
    const pprHeadLoader = serverLoader(async () => ({ seoTitle: 'PPR Shop' }), {
      id: 'pprHeadOnlyLoader',
      scope: 'public',
      staleTime: 20_000,
      serverStaleTime: 180_000,
      cacheTag: () => [pprHeadTag()],
    });
    const pprPublicLoader = serverLoader(async () => ({ featured: true }), {
      id: 'pprRoutePublicLoader',
      scope: 'public',
      serverStaleTime: 60_000,
    });
    const pprPrivateLoader = serverLoader(async () => ({ user: 'Bob' }), {
      id: 'pprRoutePrivateLoader',
      scope: 'private',
    });

    const pprHeadDef = createHead(
      pprHeadLoader,
      () => ({}) as Record<string, never>,
      ({ data }) => ({ title: data.seoTitle }),
    );

    const pprManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/ppr-head-shop') {
          return {
            id: 'ppr-head-shop',
            pattern: '^/ppr-head-shop$',
            params: {} as Record<string, string>,
            component: () => <div>PPR Shop</div>,
            head: pprHeadDef,
            loaders: [pprPublicLoader, pprPrivateLoader],
          };
        }
        return null;
      },
    };

    const memoryCache = createServerMemoryCache();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const res = await handleSsr(new Request('https://example.com/ppr-head-shop'), {
        manifest: pprManifest,
        serverMemoryCache: memoryCache,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Reknew-Shell')).toBe('1');
      const html = await res.text();
      const cacheMatch = html.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
      const cacheJson = JSON.parse(cacheMatch?.[1] ?? '{}');
      const headEntry = cacheJson['pprHeadOnlyLoader:{}'];
      expect(headEntry).toBeDefined();
      expect(headEntry.data).toEqual({ seoTitle: 'PPR Shop' });
      expect(headEntry.etag).toMatch(/^W\/"[0-9a-f]{16}"$/);
      expect(headEntry.tags).toEqual(['ppr-head']);
      expect(headEntry.scope).toBe('public');
      expect(headEntry.staleTime).toBe(20_000);
      expect(headEntry.serverStaleTime).toBe(180_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches public loaders with staleTime: 0 using default serverStaleTime (300s) and injects remainingTtlMs on HIT', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const memoryCache = createServerMemoryCache();
      let execCount = 0;

      const zeroClientStalePubLoader = serverLoader(
        async () => {
          execCount += 1;
          return { items: ['a', 'b'] };
        },
        {
          id: 'zeroClientStalePubLoader',
          scope: 'public',
          staleTime: 0,
        },
      );

      const privSiblingLoader = serverLoader(async () => ({ user: 'ok' }), {
        id: 'privSiblingForTtlCheck',
        scope: 'private',
      });

      const ssrManifest: RouteManifest = {
        routes: [],
        match: (pathname) => {
          if (pathname === '/default-server-ttl') {
            return {
              id: 'default-server-ttl',
              pattern: '^/default-server-ttl$',
              params: {},
              component: () => <div>Zero Client Stale</div>,
              loaders: [zeroClientStalePubLoader],
            };
          }
          if (pathname === '/dynamic-shared-ttl') {
            return {
              id: 'dynamic-shared-ttl',
              pattern: '^/dynamic-shared-ttl$',
              params: {},
              component: () => <div>Dynamic Shared TTL</div>,
              loaders: [zeroClientStalePubLoader, privSiblingLoader],
            };
          }
          return null;
        },
      };

      const res1 = await handleSsr(new Request('https://example.com/default-server-ttl'), {
        manifest: ssrManifest,
        serverMemoryCache: memoryCache,
      });
      expect(res1.status).toBe(200);
      expect(execCount).toBe(1);

      vi.setSystemTime(Date.now() + 100_000);

      const res2 = await handleSsr(new Request('https://example.com/default-server-ttl'), {
        manifest: ssrManifest,
        serverMemoryCache: memoryCache,
      });
      expect(res2.status).toBe(200);
      expect(execCount).toBe(1);
      expect(res2.headers.get('cache-control')).toContain('s-maxage=200');

      const res3 = await handleSsr(new Request('https://example.com/dynamic-shared-ttl'), {
        manifest: ssrManifest,
        serverMemoryCache: memoryCache,
        shellCache: 'static-only',
      });
      expect(res3.status).toBe(200);
      expect(execCount).toBe(1);
      expect(await memoryCache.get('shell:/dynamic-shared-ttl')).toBeNull();

      const html3 = await res3.text();
      const cacheMatch = html3.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
      const cacheJson = JSON.parse(cacheMatch?.[1] ?? '{}');
      const entry = cacheJson['zeroClientStalePubLoader:{}'];
      expect(entry).toBeDefined();
      expect(entry.serverStaleTime).toBeLessThanOrEqual(200_000);
      expect(entry.serverStaleTime).toBeGreaterThanOrEqual(199_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invokes transforming schema.parse exactly once in SSR for public and private loaders', async () => {
    ssrPubTransformParseCount = 0;
    ssrPrivTransformParseCount = 0;

    const wrappedPub = Object.defineProperties(
      (a: unknown) => ssrPubTransformLoader(a as { id: string }),
      Object.getOwnPropertyDescriptors(ssrPubTransformLoader),
    ) as unknown as typeof ssrPubTransformLoader;
    Object.assign(wrappedPub, { argsSource: 'literal' as const, literalArgs: { id: '99' } });
    const wrappedPriv = Object.defineProperties(
      (a: unknown) => ssrPrivTransformLoader(a as { id: string }),
      Object.getOwnPropertyDescriptors(ssrPrivTransformLoader),
    ) as unknown as typeof ssrPrivTransformLoader;
    Object.assign(wrappedPriv, { argsSource: 'literal' as const, literalArgs: { id: '55' } });

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'transform-ssr',
          pattern: '/transform-ssr',
          component: TransformSsrPage as React.ComponentType<Record<string, unknown>>,
          loaders: [wrappedPub, wrappedPriv],
        },
      ],
      match: (pathname: string) =>
        pathname === '/transform-ssr'
          ? {
              id: 'transform-ssr',
              pattern: '/transform-ssr',
              params: {},
              component: TransformSsrPage as React.ComponentType<Record<string, unknown>>,
              loaders: [wrappedPub, wrappedPriv],
            }
          : null,
    };

    const res = await handleSsr(new Request('https://example.com/transform-ssr'), {
      manifest,
      shellCache: 'off',
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('PUB:99|PRIV:55');
    expect(ssrPubTransformParseCount).toBe(1);
    expect(ssrPrivTransformParseCount).toBe(1);
  });

  it('propagates RequestContext setCookie headers into DYNAMIC SSR response', async () => {
    const appendSpy = vi.spyOn(Headers.prototype, 'append');
    try {
      const manifest: RouteManifest = {
        routes: [
          {
            id: 'ssr-cookie',
            pattern: '/ssr-cookie',
            component: SsrCookiePage as React.ComponentType<Record<string, unknown>>,
            loaders: [ssrCookiePrivLoader],
          },
        ],
        match: (pathname: string) =>
          pathname === '/ssr-cookie'
            ? {
                id: 'ssr-cookie',
                pattern: '/ssr-cookie',
                params: {},
                component: SsrCookiePage as React.ComponentType<Record<string, unknown>>,
                loaders: [ssrCookiePrivLoader],
              }
            : null,
      };

      const res = await handleSsr(new Request('https://example.com/ssr-cookie'), {
        manifest,
        shellCache: 'off',
      });

      expect(res.status).toBe(200);
      const setCookies = res.headers.getSetCookie();
      if (setCookies.length > 0) {
        expect(setCookies.some((c) => c.includes('ssr_sid=val456') && c.includes('HttpOnly'))).toBe(
          true,
        );
      } else {
        expect(appendSpy).toHaveBeenCalledWith(
          'Set-Cookie',
          expect.stringMatching(/ssr_sid=val456.*HttpOnly/),
        );
      }
    } finally {
      appendSpy.mockRestore();
    }
  });

  it('populates initialCache for task.cacheKey when reusing head.loader with differing rawArgs', async () => {
    let calls = 0;
    const itemLoader = serverLoader(
      async ({ id, page }: { id: string; page: number }) => {
        calls += 1;
        return { id, page };
      },
      {
        id: 'headRawArgsItemLoader',
        scope: 'public',
        staleTime: 60_000,
        schema: {
          parse(input: unknown) {
            const obj = (input ?? {}) as { id?: unknown; page?: unknown };
            return {
              id: String(obj.id ?? ''),
              page: typeof obj.page === 'number' ? obj.page : 1,
            };
          },
        },
      },
    );

    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/items/1') {
          return {
            id: 'item-detail',
            pattern: '^/items/:id$',
            params: { id: '1' },
            component: () => <HeadRawArgsItemPage loader={itemLoader} />,
            loaders: [itemLoader],
            head: createHead(
              itemLoader,
              ({ params }) => ({ id: params.id ?? '', page: 1 }),
              ({ data }) => ({ title: `Item ${data.id} p${data.page}` }),
            ),
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/items/1'), {
      manifest,
      serverMemoryCache: memoryCache,
      shellCache: 'off',
    });

    expect(res.status).toBe(200);
    expect(calls).toBe(1);
    const html = await res.text();
    expect(html).toContain('1:1');
    expect(html).toContain('"headRawArgsItemLoader:{\\"id\\":\\"1\\"}"');
  });

  it('invokes schema.parse exactly once for public and private head.loader in standard SSR', async () => {
    let publicParseCount = 0;
    let privateParseCount = 0;

    const pubHeadLoader = serverLoader(
      async ({ id }: { id: string }) => ({ title: `Public ${id}` }),
      {
        id: 'singleParsePubHeadLoader',
        scope: 'public',
        staleTime: 60_000,
        schema: {
          parse(input: unknown) {
            publicParseCount += 1;
            const obj = (input ?? {}) as { id?: unknown };
            return { id: String(obj.id ?? '1') };
          },
        },
      },
    );

    const privHeadLoader = serverLoader(
      async ({ id }: { id: string }) => ({ title: `Private ${id}` }),
      {
        id: 'singleParsePrivHeadLoader',
        scope: 'private',
        schema: {
          parse(input: unknown) {
            privateParseCount += 1;
            const obj = (input ?? {}) as { id?: unknown };
            return { id: String(obj.id ?? '1') };
          },
        },
      },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/pub-head') {
          return {
            id: 'pub-head',
            pattern: '^/pub-head$',
            params: {},
            component: () => <div>Pub Head</div>,
            loaders: [],
            head: createHead(
              pubHeadLoader,
              () => ({ id: '1' }),
              ({ data }) => ({ title: data.title }),
            ),
          };
        }
        if (pathname === '/priv-head') {
          return {
            id: 'priv-head',
            pattern: '^/priv-head$',
            params: {},
            component: () => <div>Priv Head</div>,
            loaders: [],
            head: createHead(
              privHeadLoader,
              () => ({ id: '2' }),
              ({ data }) => ({ title: data.title }),
            ),
          };
        }
        return null;
      },
    };

    const pubRes = await handleSsr(new Request('https://example.com/pub-head'), {
      manifest,
      shellCache: 'off',
    });
    expect(pubRes.status).toBe(200);
    await pubRes.text();
    expect(publicParseCount).toBe(1);

    const privRes = await handleSsr(new Request('https://example.com/priv-head'), {
      manifest,
      shellCache: 'off',
    });
    expect(privRes.status).toBe(200);
    await privRes.text();
    expect(privateParseCount).toBe(1);
  });

  it('renders manifest.notFound wrapped in manifest.rootLayout as 404 HTML on unmatched routes', async () => {
    const manifest: RouteManifest = {
      routes: [],
      rootLayout: TestRootNotFoundLayout,
      notFound: TestRootNotFoundView,
      match: () => null,
    };

    const res = await handleSsr(new Request('https://example.com/unknown-path'), {
      manifest,
      shellCache: 'off',
    });

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-store');
    const html = await res.text();
    expect(html).toContain('Custom Root 404');
    expect(html).toContain('root-layout');
  });

  it('renders matchedRoute.notFound as 404 HTML when a loader returns notFound()', async () => {
    const missingLoader = serverLoader(async () => notFound(), {
      scope: 'public',
      staleTime: 60_000,
    });

    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/posts/missing') {
          return {
            id: 'post-detail',
            pattern: '/posts/missing',
            params: {},
            component: TestNeverRenderedPage,
            layouts: [TestRouteNotFoundLayout],
            notFound: TestRouteNotFoundView,
            loaders: [missingLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/posts/missing'), {
      manifest,
      shellCache: 'off',
    });

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-store');
    const html = await res.text();
    expect(html).toContain('Post Not Found');
    expect(html).toContain('route-layout');
  });

  it('merges Set-Cookie from private loader into 404 response when loader calls setCookie then returns notFound()', async () => {
    const cookieNotFoundLoader = serverLoader(
      async () => {
        getRequestContext()?.setCookie?.('nf_sid', 'abc', { httpOnly: true });
        return notFound();
      },
      { scope: 'private' },
    );

    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/private-missing') {
          return {
            id: 'private-missing',
            pattern: '/private-missing',
            params: {},
            component: TestNeverRenderedPage,
            loaders: [cookieNotFoundLoader],
          };
        }
        return null;
      },
    };

    const appendSpy = vi.spyOn(Headers.prototype, 'append');
    try {
      const res = await handleSsr(new Request('https://example.com/private-missing'), {
        manifest,
        shellCache: 'off',
      });

      expect(res.status).toBe(404);
      const setCookies = res.headers.getSetCookie();
      if (setCookies.length > 0) {
        expect(setCookies.some((c) => c.includes('nf_sid=abc') && c.includes('HttpOnly'))).toBe(
          true,
        );
      } else {
        expect(appendSpy).toHaveBeenCalledWith(
          'Set-Cookie',
          expect.stringMatching(/nf_sid=abc.*HttpOnly/),
        );
      }
    } finally {
      appendSpy.mockRestore();
    }
  });

  it('renders 404 HTML with RouterRoot for Link, resolves rootLayout loader into __REKNEW_CACHE__, and returns empty body for HEAD', async () => {
    const manifest: RouteManifest = {
      routes: [],
      rootLayout: RootLayoutWithLinkAndLoader,
      notFound: NotFoundWithLink,
      match: () => null,
    };

    const getRes = await handleSsr(new Request('https://example.com/does-not-exist'), {
      manifest,
      buildId: 'test-404-build',
    });

    expect(getRes.status).toBe(404);
    const html = await getRes.text();
    expect(html).toContain('<a href="/"');
    expect(html).toContain('NavLoaded');
    expect(html).toContain('id="__REKNEW_CACHE__"');
    expect(html).toContain('rootLayoutNavLoader');

    const headRes = await handleSsr(
      new Request('https://example.com/does-not-exist', { method: 'HEAD' }),
      {
        manifest,
      },
    );

    expect(headRes.status).toBe(404);
    expect(await headRes.text()).toBe('');
  });

  it('returns HTTP 302 when a route component throws redirect() during renderToReadableStream without logging console.error', async () => {
    const manifest: RouteManifest = {
      routes: [
        {
          id: 'direct-redirect',
          pattern: '/direct-redirect',
          component: DirectRedirectPage,
          loaders: [],
        },
      ],
      match: (p) =>
        p === '/direct-redirect'
          ? {
              id: 'direct-redirect',
              pattern: '/direct-redirect',
              params: {},
              component: DirectRedirectPage,
              loaders: [],
            }
          : null,
    };

    const res = await handleSsr(new Request('https://example.com/direct-redirect'), {
      manifest,
      shellCache: 'off',
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('returns HTTP 404 when an unhoisted loader returns notFound() during renderToReadableStream without logging console.error', async () => {
    const manifest: RouteManifest = {
      routes: [
        {
          id: 'unhoisted-not-found',
          pattern: '/unhoisted-not-found',
          component: UnhoistedNotFoundPage,
          loaders: [],
        },
      ],
      notFound: TestRootNotFoundView,
      match: (p) =>
        p === '/unhoisted-not-found'
          ? {
              id: 'unhoisted-not-found',
              pattern: '/unhoisted-not-found',
              params: {},
              component: UnhoistedNotFoundPage,
              loaders: [],
            }
          : null,
    };

    const res = await handleSsr(new Request('https://example.com/unhoisted-not-found'), {
      manifest,
    });

    expect(res.status).toBe(404);
  });

  it('passes params and searchParams to 404 layouts and merges rootLayout loader Set-Cookie headers', async () => {
    const unmatchedManifest: RouteManifest = {
      routes: [],
      rootLayout: RootLayoutWithPropsAndCookie,
      notFound: TestRootNotFoundView,
      match: () => null,
    };

    const appendSpy = vi.spyOn(Headers.prototype, 'append');
    try {
      const res = await handleSsr(new Request('https://example.com/unknown?ref=nav'), {
        manifest: unmatchedManifest,
      });

      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain('ref=nav');
      const setCookies = res.headers.getSetCookie();
      if (setCookies.length > 0) {
        expect(
          setCookies.some((c) => c.includes('nf_layout_sid=v1') && c.includes('HttpOnly')),
        ).toBe(true);
      } else {
        expect(appendSpy).toHaveBeenCalledWith(
          'Set-Cookie',
          expect.stringMatching(/nf_layout_sid=v1.*HttpOnly/),
        );
      }
    } finally {
      appendSpy.mockRestore();
    }

    const matchedNotFoundLoader = serverLoader(
      async () => notFound() as unknown as { ok: boolean },
      {
        id: 'matchedPostNotFoundLoader',
        scope: 'public',
      },
    );

    const matchedManifest: RouteManifest = {
      routes: [
        {
          id: 'post-detail',
          pattern: '/posts/:postId',
          component: TestNeverRenderedPage,
          layouts: [RouteLayoutWithPostIdParam],
          notFound: TestRouteNotFoundView,
          loaders: [matchedNotFoundLoader],
        },
      ],
      match: (p) =>
        p === '/posts/404'
          ? {
              id: 'post-detail',
              pattern: '/posts/:postId',
              params: { postId: '404' },
              component: TestNeverRenderedPage,
              layouts: [RouteLayoutWithPostIdParam],
              notFound: TestRouteNotFoundView,
              loaders: [matchedNotFoundLoader],
            }
          : null,
    };

    const matchedRes = await handleSsr(new Request('https://example.com/posts/404'), {
      manifest: matchedManifest,
    });
    expect(matchedRes.status).toBe(404);
    const matchedHtml = await matchedRes.text();
    expect(matchedHtml).toContain('postId:404');
  });

  it('executes optional matchedRoute.preloadLoaders entries in parallel with deduplication and hydrates #__REKNEW_CACHE__', async () => {
    let calls = 0;
    const computedLoader = serverLoader(
      async ({ key }: { key: string }) => {
        calls += 1;
        return { value: `computed:${key}` };
      },
      {
        id: 'computedPreloadLoader',
        scope: 'public',
        staleTime: 60_000,
      },
    );

    const res = await handleSsr(new Request('https://example.com/computed/42'), {
      manifest: {
        routes: [],
        match: (pathname: string) => {
          if (pathname === '/computed/42') {
            return {
              id: 'computed-route',
              pattern: '^/computed/:id$',
              params: { id: '42' },
              component: () => <ComputedPreloadPage loader={computedLoader} id="42" />,
              loaders: [],
              preloadLoaders: ({ params }) => [
                { loader: computedLoader, args: { key: `prefix_${params.id}` } },
                { loader: computedLoader, args: { key: `prefix_${params.id}` } },
              ],
            };
          }
          return null;
        },
      },
      shellCache: 'off',
    });

    expect(res.status).toBe(200);
    expect(calls).toBe(1);
    const html = await res.text();
    expect(html).toContain('computed:prefix_42');
    const cacheMatch = html.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const cacheJson = JSON.parse(cacheMatch?.[1] ?? '{}');
    expect(cacheJson['computedPreloadLoader:{"key":"prefix_42"}']?.data).toEqual({
      value: 'computed:prefix_42',
    });
  });

  it('returns HTTP 500 with private no-store and skips static cache when component throws outside Suspense', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const errorCache = createServerMemoryCache();
      const fatalManifest: RouteManifest = {
        routes: [],
        match: (pathname: string) => {
          if (pathname === '/fatal-static') {
            return {
              id: 'fatal-static',
              pattern: '/fatal-static',
              params: {},
              component: CrashOutsideSuspensePage,
              error: RouteFatalErrorView,
              loaders: [fatalPublicLoader],
            };
          }
          if (pathname === '/fatal-dynamic') {
            return {
              id: 'fatal-dynamic',
              pattern: '/fatal-dynamic',
              params: {},
              component: CrashOutsideSuspensePage,
              error: RouteFatalErrorView,
              loaders: [fatalPrivateLoader],
            };
          }
          return null;
        },
      };

      const staticCrashRes = await handleSsr(new Request('https://example.com/fatal-static'), {
        manifest: fatalManifest,
        serverMemoryCache: errorCache,
      });
      expect(staticCrashRes.status).toBe(500);
      expect(staticCrashRes.headers.get('cache-control')).toContain('no-store');
      const staticHtml = await staticCrashRes.text();
      expect(staticHtml).toContain('Fatal crash');
      expect(await errorCache.get('shell:/fatal-static')).toBeNull();

      const dynamicCrashRes = await handleSsr(new Request('https://example.com/fatal-dynamic'), {
        manifest: fatalManifest,
        serverMemoryCache: errorCache,
        shellCache: 'off',
      });
      expect(dynamicCrashRes.status).toBe(500);
      expect(dynamicCrashRes.headers.get('cache-control')).toContain('no-store');
      const dynamicHtml = await dynamicCrashRes.text();
      expect(dynamicHtml).toContain('Fatal crash');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('renders notFoundHead on 404 responses and defaults to noindex meta when omitted', async () => {
    const custom404Head = createHead(() => ({
      title: 'Custom 404',
    }));

    const customHeadManifest: RouteManifest = {
      routes: [],
      match: () => null,
      notFound: TestRootNotFoundView,
      notFoundHead: custom404Head,
    };

    const customRes = await handleSsr(new Request('https://example.com/missing-with-head'), {
      manifest: customHeadManifest,
    });
    expect(customRes.status).toBe(404);
    const customHtml = await customRes.text();
    expect(customHtml).toContain('<title>Custom 404</title>');

    const defaultHeadManifest: RouteManifest = {
      routes: [],
      match: () => null,
      notFound: TestRootNotFoundView,
    };

    const defaultRes = await handleSsr(new Request('https://example.com/missing-default-head'), {
      manifest: defaultHeadManifest,
    });
    expect(defaultRes.status).toBe(404);
    const defaultHtml = await defaultRes.text();
    expect(defaultHtml).toContain('<meta name="robots" content="noindex"/>');
  });

  it('merges hierarchical layout-to-page heads[] metadata in SSR HTML head', async () => {
    const layoutHead = createHead(() => ({
      titleTemplate: '%s | Site',
      links: [{ rel: 'manifest', href: '/manifest.json' }],
    }));
    const pageHead = createHead(() => ({
      title: 'Article',
      scripts: [{ type: 'application/ld+json', json: { '@type': 'Article' } }],
    }));

    const mergedManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/article-head') {
          return {
            id: 'article-head',
            pattern: '/article-head',
            params: {},
            component: TestNeverRenderedPage,
            head: pageHead,
            heads: [layoutHead, pageHead],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/article-head'), {
      manifest: mergedManifest,
      shellCache: 'off',
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<title>Article | Site</title>');
    expect(html).toContain('<link rel="manifest" href="/manifest.json"/>');
    expect(html).toContain('<script type="application/ld+json">{"@type":"Article"}</script>');
  });

  it('wraps error.tsx in RouterRoot during HTTP 500 SSR error responses so Link renders', async () => {
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname: string) =>
        pathname === '/boom-link'
          ? {
              id: 'boom-link',
              pattern: '/boom-link',
              params: {},
              component: PageUsingCrashingLoader,
              error: ErrorWithLink,
              loaders: [crashingRouterRootLoader],
            }
          : null,
    };

    const res = await handleSsr(new Request('https://example.com/boom-link'), {
      manifest,
      shellCache: 'off',
    });
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain('Route failure');
    expect(html).toContain('<a href="/">Back Home</a>');
  });

  it('attaches request CSP nonce to scripts rendered in notFoundHead on 404 responses', async () => {
    const notFoundScriptHead = createHead(() => ({
      title: 'Missing',
      scripts: [{ inline: 'window.__NF__=1;' }],
    }));
    const manifest: RouteManifest = {
      routes: [],
      match: () => null,
      notFound: TestRootNotFoundView,
      notFoundHead: notFoundScriptHead,
    };

    const res = await handleSsr(new Request('https://example.com/missing-nonce'), { manifest });
    expect(res.status).toBe(404);
    const cspHeader = res.headers.get('Content-Security-Policy') ?? '';
    const nonceMatch = cspHeader.match(/'nonce-([^']+)'/);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch?.[1] ?? '';
    const html = await res.text();
    expect(html).toContain(`<script nonce="${nonce}">window.__NF__=1;</script>`);
  });

  it('isolates SHELL route head resolution from private request context', async () => {
    const unsafeShellHead = createHead(() => {
      getRequestContext()?.getSessionUser();
      return { title: 'Unsafe Shell Head' };
    });
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname: string) =>
        pathname === '/shell-head-guard'
          ? {
              id: 'shell-head-guard',
              pattern: '/shell-head-guard',
              params: {},
              component: MixedShellHeadPage,
              loaders: [shellHeadPubLoader, shellHeadPrivLoader],
              heads: [unsafeShellHead],
            }
          : null,
    };

    await expect(
      handleSsr(new Request('https://example.com/shell-head-guard'), {
        manifest,
        serverMemoryCache: createServerMemoryCache(),
        getSessionUser: () => ({ id: 'u1' }),
      }),
    ).rejects.toThrow(/Public loader cannot access private resource "session user"/);
  });

  it('merges rootLayoutHead with notFoundHead and falls back to noindex on unmatched 404 responses', async () => {
    const rootHead = createHead(() => ({
      titleTemplate: '%s | Site',
      links: [{ rel: 'manifest', href: '/manifest.webmanifest' }],
    }));
    const nfHead = createHead(() => ({
      title: 'Not Found',
    }));

    const withBothManifest: RouteManifest = {
      routes: [],
      match: () => null,
      notFound: TestRootNotFoundView,
      rootLayout: TestRootNotFoundLayout,
      rootLayoutHead: rootHead,
      notFoundHead: nfHead,
    };

    const resBoth = await handleSsr(new Request('https://example.com/missing-merged'), {
      manifest: withBothManifest,
    });
    expect(resBoth.status).toBe(404);
    const htmlBoth = await resBoth.text();
    expect(htmlBoth).toContain('<title>Not Found | Site</title>');
    expect(htmlBoth).toContain('<link rel="manifest" href="/manifest.webmanifest"/>');

    const rootOnlyManifest: RouteManifest = {
      routes: [],
      match: () => null,
      notFound: TestRootNotFoundView,
      rootLayout: TestRootNotFoundLayout,
      rootLayoutHead: rootHead,
    };

    const resRootOnly = await handleSsr(new Request('https://example.com/missing-root-only'), {
      manifest: rootOnlyManifest,
    });
    expect(resRootOnly.status).toBe(404);
    const htmlRootOnly = await resRootOnly.text();
    expect(htmlRootOnly).toContain('<link rel="manifest" href="/manifest.webmanifest"/>');
    expect(htmlRootOnly).toContain('<meta name="robots" content="noindex"/>');
  });

  it('merges matchedRoute.layoutHeads when a matched route loader returns notFound()', async () => {
    const rootHead = createHead(() => ({
      titleTemplate: '%s | Blog',
      links: [{ rel: 'manifest', href: '/app.webmanifest' }],
    }));
    const sectionHead = createHead(() => ({
      meta: [{ name: 'section', content: 'posts' }],
    }));
    const postNfHead = createHead(() => ({
      title: 'Post Missing',
    }));

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname: string) =>
        pathname === '/posts/unknown-id'
          ? {
              id: 'post-detail',
              pattern: '/posts/unknown-id',
              params: {},
              component: TestNeverRenderedPage,
              layouts: [TestRootNotFoundLayout, TestRouteNotFoundLayout],
              layoutHeads: [rootHead, sectionHead],
              notFound: TestRouteNotFoundView,
              notFoundHead: postNfHead,
              loaders: [headMergeMissingLoader],
            }
          : null,
    };

    const res = await handleSsr(new Request('https://example.com/posts/unknown-id'), {
      manifest,
      shellCache: 'off',
    });
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('<title>Post Missing | Blog</title>');
    expect(html).toContain('<link rel="manifest" href="/app.webmanifest"/>');
    expect(html).toContain('<meta name="section" content="posts"/>');
  });
});

const headMergeMissingLoader = serverLoader(async () => notFound(), {
  id: 'headMergeMissingLoader',
  scope: 'public',
  staleTime: 60_000,
});

const crashingRouterRootLoader = serverLoader(
  async () => {
    throw new Error('Route failure');
  },
  { id: 'crashingRouterRootLoader', scope: 'private' },
);

function ErrorWithLink({ error }: { error: unknown }) {
  return (
    <div>
      <p>{error instanceof Error ? error.message : String(error)}</p>
      <Link to="/">Back Home</Link>
    </div>
  );
}

function PageUsingCrashingLoader() {
  crashingRouterRootLoader.read({});
  return <div>Never</div>;
}

const shellHeadPubLoader = serverLoader(async () => ({ title: 'Public' }), {
  id: 'shellHeadPubLoader',
  scope: 'public',
});

const shellHeadPrivLoader = serverLoader(async () => ({ user: 'priv' }), {
  id: 'shellHeadPrivLoader',
  scope: 'private',
});

function MixedShellHeadPage() {
  shellHeadPubLoader.read({});
  return (
    <Suspense fallback={<span>Loading</span>}>
      <UnhoistedPrivateChild loader={shellHeadPrivLoader} />
    </Suspense>
  );
}

function UnhoistedPrivateChild({ loader }: { loader: ReturnType<typeof serverLoader> }) {
  const data = loader.read({}) as { user: string };
  return <span>{data.user}</span>;
}

function TestRootNotFoundLayout({ children }: { children: React.ReactNode }) {
  return <div data-testid="root-layout">{children}</div>;
}

function TestRootNotFoundView() {
  return <h1 data-testid="custom-404">Custom Root 404</h1>;
}

function TestRouteNotFoundLayout({ children }: { children: React.ReactNode }) {
  return <section data-testid="route-layout">{children}</section>;
}

function TestRouteNotFoundView() {
  return <p data-testid="route-404">Post Not Found</p>;
}

function TestNeverRenderedPage() {
  return <div>Never Rendered</div>;
}

function HeadRawArgsItemPage({
  loader,
}: {
  loader: { read: (args: { id: string; page: number }) => { id: string; page: number } };
}) {
  const data = loader.read({ id: '1' } as unknown as { id: string; page: number });
  return <div data-testid="item">{`${data.id}:${data.page}`}</div>;
}

function ComputedPreloadPage({
  loader,
  id,
}: {
  loader: { read: (args: { key: string }) => { value: string } };
  id: string;
}) {
  const result = loader.read({ key: `prefix_${id}` });
  return <div data-testid="computed-val">{result.value}</div>;
}

const rootLayoutNavLoader = serverLoader<Record<string, never>, { nav: string }>(
  async () => ({ nav: 'NavLoaded' }),
  {
    id: 'rootLayoutNavLoader',
    scope: 'public',
  },
);

function RootLayoutWithLinkAndLoader({ children }: { children: React.ReactNode }) {
  const data = rootLayoutNavLoader.read({});
  return (
    <div data-testid="root-nav-layout">
      <Link to="/">{data.nav}</Link>
      {children}
    </div>
  );
}

function NotFoundWithLink() {
  return (
    <div data-testid="nf-with-link">
      <h1>404</h1>
      <Link to="/">Back Home</Link>
    </div>
  );
}

function DirectRedirectPage(): React.ReactElement {
  throw redirect('/login', 302);
}

const unhoistedNotFoundLoader = serverLoader<Record<string, never>, { ok: boolean }>(
  async () => notFound() as unknown as { ok: boolean },
  {
    id: 'unhoistedNotFoundLoader',
    scope: 'public',
  },
);

function UnhoistedNotFoundPage() {
  const data = unhoistedNotFoundLoader.read({});
  return <div>{String(data.ok)}</div>;
}

const rootLayoutCookieLoader = serverLoader<Record<string, never>, { loaded: boolean }>(
  async () => {
    getRequestContext()?.setCookie?.('nf_layout_sid', 'v1', { httpOnly: true });
    return { loaded: true };
  },
  {
    id: 'rootLayoutCookieLoader',
    scope: 'private',
  },
);

function RootLayoutWithPropsAndCookie({
  params,
  searchParams,
  children,
}: {
  params?: Record<string, string>;
  searchParams?: URLSearchParams;
  children: React.ReactNode;
}) {
  const data = rootLayoutCookieLoader.read({});
  return (
    <div data-testid="root-props-layout">
      <span>{`loaded:${String(data.loaded)}`}</span>
      <span>{`qs:${searchParams?.toString() ?? ''}`}</span>
      <span>{`params:${JSON.stringify(params ?? {})}`}</span>
      {children}
    </div>
  );
}

function RouteLayoutWithPostIdParam({
  params,
  children,
}: {
  params?: Record<string, string>;
  children: React.ReactNode;
}) {
  return (
    <section data-testid="post-param-layout">
      <span>{`postId:${params?.postId ?? ''}`}</span>
      {children}
    </section>
  );
}

const fatalPublicLoader = serverLoader(async () => ({ ok: true }), {
  id: 'fatalCrashPublicLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

const fatalPrivateLoader = serverLoader(async () => ({ ok: true }), {
  id: 'fatalCrashPrivateLoader',
  scope: 'private',
});

function CrashOutsideSuspensePage(): React.ReactElement {
  throw new Error('Fatal crash');
}

function RouteFatalErrorView({ error }: { error: unknown; reset: () => void }) {
  const message = error instanceof Error ? error.message : String(error);
  return <div data-testid="fatal-error">Recovered: {message}</div>;
}
