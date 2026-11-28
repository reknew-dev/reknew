import type React from 'react';
import { Suspense } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createHead, useRouter } from '../../packages/reknew/src/index';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { createTag, notFound, serverLoader } from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import { getRequestContext } from '../../packages/reknew/src/server/request-context';
import type { RouteManifest } from '../../packages/reknew/src/types';

const zeroHoistedPrivLoader = serverLoader(
  async () => {
    const user = getRequestContext()?.getSessionUser<{ name: string }>();
    return { owner: user?.name ?? 'anon' };
  },
  {
    id: 'zeroHoistedPrivLoader',
    scope: 'private',
  },
);

function ZeroHoistedPrivatePage() {
  const data = zeroHoistedPrivLoader.read({});
  return <div>{`owner:${data.owner}`}</div>;
}

function QueryAwareSsrPage({ searchParams }: { searchParams: URLSearchParams }) {
  const { searchParams: routerSearch } = useRouter();
  return (
    <div>{`prop:${searchParams.get('q') ?? 'none'}|router:${routerSearch.get('q') ?? 'none'}`}</div>
  );
}

const unhoistedDynLoader = serverLoader(async () => ({ secret: 'unhoisted-dyn-value' }), {
  id: 'unhoistedDynSsrLoader',
  scope: 'private',
});

function DynamicUnhoistedPage() {
  const data = unhoistedDynLoader.read({});
  return <div>{data.secret}</div>;
}

const fastPprPrivLoader = serverLoader(
  async () => {
    await new Promise((r) => setTimeout(r, 5));
    return { fast: true };
  },
  { id: 'fastPprPrivLoader', scope: 'private' },
);

const slowPprPrivLoader = serverLoader(
  async () => {
    await new Promise((r) => setTimeout(r, 60));
    return { slow: true };
  },
  { id: 'slowPprPrivLoader', scope: 'private' },
);

const failingPprPrivLoader = serverLoader(
  async () => {
    throw notFound();
  },
  { id: 'failingPprPrivLoader', scope: 'private' },
);

const ProductsTag = createTag(() => 'products-list');
const UserTag = createTag((id: string) => `user:${id}`);

let publicCallCount = 0;
let privateCallCount = 0;

const publicLoader = serverLoader(
  async () => {
    publicCallCount++;
    return [
      { id: 'p1', name: 'Keyboard' },
      { id: 'p2', name: 'Mouse' },
    ];
  },
  {
    id: 'publicProductsLoader',
    scope: 'public',
    schema: { parse: (d) => d },
    cacheTag: () => [ProductsTag()],
    serverStaleTime: 600_000,
  },
);

const privateLoader = serverLoader(
  async () => {
    privateCallCount++;
    return { id: 'u1', name: 'Alice' };
  },
  {
    id: 'privateUserLoader',
    scope: 'private',
    schema: { parse: (d) => d },
    cacheTag: () => [UserTag('u1')],
  },
);

function UserBanner() {
  const user = privateLoader.read({});
  return <div id="user-banner">Welcome, {user.name}</div>;
}

function UserSkeleton() {
  return <div id="user-skeleton">Loading user skeleton...</div>;
}

function MixedShopPage() {
  const products = publicLoader.read({});
  return (
    <div>
      <h1>Product Catalog</h1>
      <Suspense fallback={<UserSkeleton />}>
        <UserBanner />
      </Suspense>
      <ul id="products">
        {products.map((p) => (
          <li key={p.id}>{p.name}</li>
        ))}
      </ul>
    </div>
  );
}

const storePublicLoader = serverLoader(async () => ({ site: 'Store' }), {
  id: 'storeLoader',
  scope: 'public',
  schema: { parse: (d) => d },
  serverStaleTime: 600_000,
});

const userScopeLoader = serverLoader(
  async () => {
    const cookies = globalThis as unknown as { __CURRENT_USER__?: string };
    return { name: cookies.__CURRENT_USER__ ?? 'Guest' };
  },
  {
    id: 'userScopeLoader',
    scope: 'private',
    schema: { parse: (d) => d },
  },
);

function StoreUserBanner() {
  const u = userScopeLoader.read({});
  return <div>User: {u.name}</div>;
}

function StorePage() {
  storePublicLoader.read({});
  return (
    <div>
      <Suspense fallback={<div>Loading...</div>}>
        <StoreUserBanner />
      </Suspense>
    </div>
  );
}

let versionPublicCount = 0;
const versionedPublicLoader = serverLoader(
  async () => {
    versionPublicCount++;
    return { version: versionPublicCount };
  },
  {
    id: 'versionedPublicLoader',
    scope: 'public',
    schema: { parse: (d) => d },
    cacheTag: () => [ProductsTag()],
    serverStaleTime: 600_000,
  },
);

const testPrivateLoader = serverLoader(async () => ({ user: 'test' }), {
  id: 'testPrivateLoader',
  scope: 'private',
  schema: { parse: (d) => d },
});

function VersionPrivateBanner() {
  testPrivateLoader.read({});
  return <div>Private user</div>;
}

function VersionPage() {
  const data = versionedPublicLoader.read({});
  return (
    <div>
      <span>Public Version {data.version}</span>
      <Suspense fallback={<div>Loading...</div>}>
        <VersionPrivateBanner />
      </Suspense>
    </div>
  );
}

describe('Static Shell Streaming PPR (Partial Prerendering)', () => {
  it('caches static HTML shell for mixed route and streams __REKNEW_PUSH__ for private loaders', async () => {
    publicCallCount = 0;
    privateCallCount = 0;
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'mixedRoute',
          pattern: '/shop',
          component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
          loaders: [publicLoader, privateLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/shop') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/shop'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res1.status).toBe(200);
    expect(res1.headers.get('X-Reknew-Shell')).toBe('1');
    expect(publicCallCount).toBe(1);
    expect(privateCallCount).toBe(1);

    const csp1 = res1.headers.get('Content-Security-Policy');
    const nonce1Match = csp1?.match(/'nonce-([A-Za-z0-9+/=]+)'/);
    expect(nonce1Match).toBeTruthy();
    const nonce1 = nonce1Match ? nonce1Match[1] : '';

    const html1 = await res1.text();
    expect(html1).toContain('<h1>Product Catalog</h1>');
    expect(html1).toContain('Loading user skeleton...');
    expect(html1).toContain('Keyboard');
    expect(html1).toContain('window.__REKNEW_PUSH__');
    expect(html1).toContain('Alice');
    expect(html1).toContain(`nonce="${nonce1}"`);
    expect(html1).not.toContain('__REKNEW_NONCE__');

    const shellCacheMatch = html1.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    expect(shellCacheMatch).not.toBeNull();
    const shellCacheJson = JSON.parse(shellCacheMatch?.[1] ?? '{}');
    expect(shellCacheJson['publicProductsLoader:{}']).toBeDefined();
    expect(shellCacheJson['publicProductsLoader:{}'].scope).toBe('public');
    expect(shellCacheJson.publicProductsLoader).toBeUndefined();
    expect(html1).toContain('window.__REKNEW_PUSH__("privateUserLoader:{}",');
    expect(html1).not.toContain('window.__REKNEW_PUSH__("privateUserLoader",');

    const cachedShell = await memoryCache.get('shell:/shop');
    expect(cachedShell).not.toBeNull();
    expect(cachedShell?.jsonPayload).toContain('__REKNEW_NONCE__');
    expect(cachedShell?.jsonPayload).toContain('Loading user skeleton...');
    expect(cachedShell?.jsonPayload).toContain('Keyboard');
    expect(cachedShell?.jsonPayload).not.toContain('Alice');
    expect(cachedShell?.tags).toContain('products-list');

    const res2 = await handleSsr(new Request('https://example.com/shop'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res2.status).toBe(200);
    expect(res2.headers.get('X-Reknew-Shell')).toBe('1');
    expect(publicCallCount).toBe(1);
    expect(privateCallCount).toBe(2);

    const csp2 = res2.headers.get('Content-Security-Policy');
    const nonce2Match = csp2?.match(/'nonce-([A-Za-z0-9+/=]+)'/);
    expect(nonce2Match).toBeTruthy();
    const nonce2 = nonce2Match ? nonce2Match[1] : '';
    expect(nonce2).not.toBe(nonce1);

    const html2 = await res2.text();
    expect(html2).toContain('<h1>Product Catalog</h1>');
    expect(html2).toContain('Loading user skeleton...');
    expect(html2).toContain('Keyboard');
    expect(html2).toContain('window.__REKNEW_PUSH__');
    expect(html2).toContain('Alice');
    expect(html2).toContain(`nonce="${nonce2}"`);
    expect(html2).not.toContain(`nonce="${nonce1}"`);
    expect(html2).not.toContain('__REKNEW_NONCE__');
  });

  it('serves caller specific private data without cross-user leakage', async () => {
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'storeRoute',
          pattern: '/store',
          component: StorePage as React.ComponentType<Record<string, unknown>>,
          loaders: [storePublicLoader, userScopeLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/store') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    (globalThis as unknown as { __CURRENT_USER__?: string }).__CURRENT_USER__ = 'User_Bob';
    const resBob = await handleSsr(new Request('https://example.com/store'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    const htmlBob = await resBob.text();
    expect(htmlBob).toContain('User_Bob');
    expect(htmlBob).not.toContain('User_Charlie');

    (globalThis as unknown as { __CURRENT_USER__?: string }).__CURRENT_USER__ = 'User_Charlie';
    const resCharlie = await handleSsr(new Request('https://example.com/store'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    const htmlCharlie = await resCharlie.text();
    expect(htmlCharlie).toContain('User_Charlie');
    expect(htmlCharlie).not.toContain('User_Bob');
  });

  it('invalidates cached static shell when public tag is invalidated', async () => {
    versionPublicCount = 0;
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'vRoute',
          pattern: '/versioned',
          component: VersionPage as React.ComponentType<Record<string, unknown>>,
          loaders: [versionedPublicLoader, testPrivateLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/versioned') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/versioned'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    const html1 = await res1.text();
    expect(html1).toContain('Public Version');
    expect(html1).toContain('1');
    expect(versionPublicCount).toBe(1);

    await memoryCache.invalidateTags(['products-list']);

    const res2 = await handleSsr(new Request('https://example.com/versioned'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    const html2 = await res2.text();
    expect(html2).toContain('Public Version');
    expect(html2).toContain('2');
    expect(versionPublicCount).toBe(2);
  });

  it('omits userScope from shared HYBRID PPR shell and streams per-request __reknew_userScope__ for both guest and user', async () => {
    publicCallCount = 0;
    privateCallCount = 0;
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'pprScopeRoute',
          pattern: '/ppr-scope',
          component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
          loaders: [publicLoader, privateLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/ppr-scope') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const guestRes = await handleSsr(new Request('https://example.com/ppr-scope'), {
      manifest,
      serverMemoryCache: memoryCache,
      buildId: 'build_ppr_1',
      userScopeSecret: 'ppr-secret',
    });
    expect(guestRes.status).toBe(200);
    const guestHtml = await guestRes.text();

    const guestShellMatch = guestHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const guestShellJson = JSON.parse(guestShellMatch?.[1] ?? '{}');
    expect(guestShellJson.userScope).toBeUndefined();
    expect(guestShellJson.buildId).toBe('build_ppr_1');
    expect(guestHtml).toContain('window.__REKNEW_PUSH__("__reknew_userScope__", "guest")');

    const authRes = await handleSsr(new Request('https://example.com/ppr-scope'), {
      manifest,
      serverMemoryCache: memoryCache,
      buildId: 'build_ppr_1',
      getSessionUser: () => ({ id: 'u7' }),
      userScopeSecret: 'ppr-secret',
    });
    expect(authRes.status).toBe(200);
    const authHtml = await authRes.text();
    expect(publicCallCount).toBe(1);
    expect(privateCallCount).toBe(2);

    const authShellMatch = authHtml.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const authShellJson = JSON.parse(authShellMatch?.[1] ?? '{}');
    expect(authShellJson.userScope).toBeUndefined();
    expect(authShellJson.buildId).toBe('build_ppr_1');
    expect(authHtml).toMatch(/window\.__REKNEW_PUSH__\("__reknew_userScope__", "hmac_[a-f0-9]+"\)/);
  });

  it('enforces PublicLoaderSecurityError when a public loader calls a private loader during HYBRID PPR shell generation', async () => {
    const { PublicLoaderSecurityError } = await import(
      '../../packages/reknew/src/server/request-context'
    );
    const { createHead } = await import('../../packages/reknew/src/runtime/react/head');
    const memoryCache = createServerMemoryCache();

    const secretPrivLoader = serverLoader(async () => ({ secret: 'leak' }), {
      id: 'secretPrivLoader',
      scope: 'private',
    });

    const leakyPubLoader = serverLoader(
      async () => {
        return await secretPrivLoader({});
      },
      {
        id: 'leakyPubLoader',
        scope: 'public',
      },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/leaky-ppr') {
          return {
            id: 'leaky-ppr',
            pattern: '^/leaky-ppr$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            head: createHead(() => ({ title: 'Leaky' })),
            loaders: [leakyPubLoader, testPrivateLoader],
          };
        }
        return null;
      },
    };

    await expect(
      handleSsr(new Request('https://example.com/leaky-ppr'), {
        manifest,
        serverMemoryCache: memoryCache,
      }),
    ).rejects.toThrow(PublicLoaderSecurityError);
  });

  it('falls back to DYNAMIC SSR when a mixed route has a private head.loader', async () => {
    const { createHead } = await import('../../packages/reknew/src/runtime/react/head');
    const memoryCache = createServerMemoryCache();

    const privHeadLoader = serverLoader(async () => ({ userName: 'Alice' }), {
      id: 'privHeadLoader',
      scope: 'private',
    });

    const headDef = createHead(
      privHeadLoader,
      () => ({}),
      ({ data }) => ({
        title: `Dashboard for ${data.userName}`,
      }),
    );

    const pubForMixed = serverLoader(async () => ({ items: [] }), {
      id: 'pubForMixed',
      scope: 'public',
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/priv-head-mixed') {
          return {
            id: 'priv-head-mixed',
            pattern: '^/priv-head-mixed$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            head: headDef,
            loaders: [pubForMixed, testPrivateLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/priv-head-mixed'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Reknew-Shell')).toBeNull();
    const html = await res.text();
    expect(html).toContain('<title>Dashboard for Alice</title>');
  });

  it('places #__REKNEW_CACHE__ before #root in streaming SSR HTML', async () => {
    const privLoader = serverLoader(async () => ({ ok: true }), {
      id: 'cacheOrderPrivLoader',
      scope: 'private',
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/cache-order') {
          return {
            id: 'cache-order',
            pattern: '^/cache-order$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            loaders: [privLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/cache-order'), { manifest });
    expect(res.status).toBe(200);
    const html = await res.text();
    const cacheIndex = html.indexOf('id="__REKNEW_CACHE__"');
    const rootIndex = html.indexOf('<div id="root">');
    expect(cacheIndex).toBeGreaterThan(-1);
    expect(rootIndex).toBeGreaterThan(-1);
    expect(cacheIndex).toBeLessThan(rootIndex);
  });

  it('preserves query parameters in SSR RouterRoot and initialCache', async () => {
    const queryLoader = Object.assign(
      serverLoader(async (args: { q?: string }) => ({ q: args.q ?? '' }), {
        id: 'ssrQueryPreservationLoader',
        scope: 'private',
      }),
      {
        argsSource: 'searchParams',
        searchParamKeyMap: { q: 'q' },
      },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/search') {
          return {
            id: 'search-query',
            pattern: '^/search$',
            params: {},
            component: QueryAwareSsrPage as React.ComponentType<Record<string, unknown>>,
            loaders: [queryLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/search?q=reknew'), { manifest });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('prop:reknew');
    expect(html).toContain('router:reknew');
    expect(html).toContain('"ssrQueryPreservationLoader:{\\"q\\":\\"reknew\\"}"');
  });

  it('emits __REKNEW_PUSH__ for unhoisted loaders in DYNAMIC streaming and returns empty body on HEAD', async () => {
    const hoistedPriv = serverLoader(async () => ({ ok: true }), {
      id: 'hoistedForDynPush',
      scope: 'private',
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/dyn-unhoisted') {
          return {
            id: 'dyn-unhoisted',
            pattern: '^/dyn-unhoisted$',
            params: {},
            component: DynamicUnhoistedPage as React.ComponentType<Record<string, unknown>>,
            loaders: [hoistedPriv],
          };
        }
        return null;
      },
    };

    const getRes = await handleSsr(new Request('https://example.com/dyn-unhoisted'), { manifest });
    expect(getRes.status).toBe(200);
    const html = await getRes.text();
    expect(html).toContain('unhoisted-dyn-value');
    expect(html).toContain('window.__REKNEW_PUSH__(');
    expect(html).toContain('unhoistedDynSsrLoader:{}');

    const headRes = await handleSsr(
      new Request('https://example.com/dyn-unhoisted', { method: 'HEAD' }),
      { manifest },
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');
  });

  it('flushes HYBRID PPR private loaders incrementally and completes document even when one loader throws notFound', async () => {
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/ppr-incremental') {
          return {
            id: 'ppr-incremental',
            pattern: '^/ppr-incremental$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            loaders: [publicLoader, slowPprPrivLoader, fastPprPrivLoader, failingPprPrivLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/ppr-incremental'), {
      manifest,
      serverMemoryCache: createServerMemoryCache(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Reknew-Shell')).toBe('1');

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          chunks.push(decoder.decode(value, { stream: true }));
        }
      }
    }

    const fullHtml = chunks.join('');
    const fastIdx = fullHtml.indexOf('fastPprPrivLoader:{}');
    const slowIdx = fullHtml.indexOf('slowPprPrivLoader:{}');
    expect(fastIdx).toBeGreaterThan(-1);
    expect(slowIdx).toBeGreaterThan(-1);
    expect(fastIdx).toBeLessThan(slowIdx);
    expect(fullHtml).toContain('failingPprPrivLoader:{}');
    expect(fullHtml).toContain('"$type":"notFound"');
    expect(fullHtml).toContain('</body>\n</html>');
  });

  it('does not schedule 5-minute GC timers when server DataCache runs during SSR', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const pubLoader = serverLoader(async () => ({ ok: true }), {
      id: 'noGcTimerPubLoader',
      scope: 'public',
      serverStaleTime: 60_000,
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/no-gc-timer') {
          return {
            id: 'no-gc-timer',
            pattern: '^/no-gc-timer$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            loaders: [pubLoader],
          };
        }
        return null;
      },
    };

    try {
      const res = await handleSsr(new Request('https://example.com/no-gc-timer'), {
        manifest,
        serverMemoryCache: createServerMemoryCache(),
      });
      expect(res.status).toBe(200);
      await res.text();
      const gcCalls = setTimeoutSpy.mock.calls.filter((call) => call[1] === 300_000);
      expect(gcCalls).toHaveLength(0);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('blocks public HTML caching when a route with zero hoisted loaders executes an unhoisted private loader', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/zero-hoisted-priv') {
          return {
            id: 'zero-hoisted-priv',
            pattern: '^/zero-hoisted-priv$',
            params: {},
            component: ZeroHoistedPrivatePage as React.ComponentType<Record<string, unknown>>,
            loaders: [],
          };
        }
        return null;
      },
    };

    const resA = await handleSsr(new Request('https://example.com/zero-hoisted-priv'), {
      manifest,
      serverMemoryCache: memoryCache,
      userScopeSecret: 'secret-key',
      getSessionUser: () => ({ id: 'u1', name: 'Alice' }),
    });
    expect(resA.status).toBe(200);
    expect(resA.headers.get('Cache-Control')).toContain('private');
    expect(resA.headers.get('Cache-Control')).toContain('no-store');
    const htmlA = await resA.text();
    expect(htmlA).toContain('owner:Alice');
    expect(htmlA).toContain('__reknew_userScope__');
    expect(htmlA).toContain('zeroHoistedPrivLoader:{}');

    const resB = await handleSsr(new Request('https://example.com/zero-hoisted-priv'), {
      manifest,
      serverMemoryCache: memoryCache,
      userScopeSecret: 'secret-key',
      getSessionUser: () => ({ id: 'u2', name: 'Bob' }),
    });
    const htmlB = await resB.text();
    expect(htmlB).toContain('owner:Bob');
    expect(htmlB).not.toContain('owner:Alice');
  });

  it('emits DYNAMIC unhoisted __REKNEW_PUSH__ scripts after </div> and before </body>', async () => {
    const hoistedPriv = serverLoader(async () => ({ ok: true }), {
      id: 'hoistedForDynOrder',
      scope: 'private',
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/dyn-push-order') {
          return {
            id: 'dyn-push-order',
            pattern: '^/dyn-push-order$',
            params: {},
            component: DynamicUnhoistedPage as React.ComponentType<Record<string, unknown>>,
            loaders: [hoistedPriv],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/dyn-push-order'), { manifest });
    expect(res.status).toBe(200);
    const html = await res.text();
    const divCloseIdx = html.lastIndexOf('</div>');
    const pushIdx = html.indexOf('window.__REKNEW_PUSH__(');
    const bodyCloseIdx = html.lastIndexOf('</body>');
    expect(divCloseIdx).toBeGreaterThan(-1);
    expect(pushIdx).toBeGreaterThan(divCloseIdx);
    expect(bodyCloseIdx).toBeGreaterThan(pushIdx);
  });

  it('places #__REKNEW_CACHE__ before <div id="root"> in HYBRID PPR responses', async () => {
    const privHole = serverLoader(async () => ({ hole: true }), {
      id: 'pprCachePosPriv',
      scope: 'private',
    });

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/ppr-cache-pos') {
          return {
            id: 'ppr-cache-pos',
            pattern: '^/ppr-cache-pos$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            loaders: [publicLoader, privHole],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/ppr-cache-pos'), {
      manifest,
      serverMemoryCache: createServerMemoryCache(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Reknew-Shell')).toBe('1');
    const html = await res.text();
    const cacheIdx = html.indexOf('id="__REKNEW_CACHE__"');
    const rootIdx = html.indexOf('<div id="root">');
    expect(cacheIdx).toBeGreaterThan(-1);
    expect(rootIdx).toBeGreaterThan(-1);
    expect(cacheIdx).toBeLessThan(rootIdx);
  });

  it('does not cache ErrorEnvelope returned from public loader in SSR serverMemoryCache', async () => {
    let calls = 0;
    const errPubLoader = serverLoader(
      async () => {
        calls += 1;
        if (calls === 1) {
          return { $type: 'error', message: 'transient' };
        }
        return { ok: true };
      },
      {
        id: 'errEnvPubLoader',
        scope: 'public',
        serverStaleTime: 60_000,
      },
    );

    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/err-env-pub') {
          return {
            id: 'err-env-pub',
            pattern: '^/err-env-pub$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            loaders: [errPubLoader],
          };
        }
        return null;
      },
    };

    await handleSsr(new Request('https://example.com/err-env-pub'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(await memoryCache.get('errEnvPubLoader:{}')).toBeNull();
  });

  it('cancels locked reactStream reader cleanly without TypeError when client cancels streaming SSR body', async () => {
    const slowPrivLoader = serverLoader(
      async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { ok: true };
      },
      { id: 'slowCancelPrivLoader', scope: 'private' },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/slow-cancel') {
          return {
            id: 'slow-cancel',
            pattern: '^/slow-cancel$',
            params: {},
            component: MixedShopPage as React.ComponentType<Record<string, unknown>>,
            loaders: [slowPrivLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/slow-cancel'), { manifest });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store, no-cache, no-transform');
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    await expect(reader?.cancel('client-abort')).resolves.toBeUndefined();
  });

  it('pushes __reknew_userScope__ in serverless streaming SSR when a zero-hoisted route runs an unhoisted private loader', async () => {
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/serverless-unhoisted') {
          return {
            id: 'serverless-unhoisted',
            pattern: '^/serverless-unhoisted$',
            params: {},
            component: ServerlessUnhoistedPage as React.ComponentType<Record<string, unknown>>,
            loaders: [],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/serverless-unhoisted'), {
      manifest,
      getSessionUser: () => ({ id: 'u_alice' }),
      userScopeSecret: 'serverless-secret',
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Role: <!-- -->member');
    expect(html).toContain('__reknew_userScope__');
    expect(html).toContain('serverlessUnhoistedPrivLoader:{}');
  });

  it('falls back to DYNAMIC SSR when HYBRID PPR shell rendering times out', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/ppr-timeout-fallback') {
          return {
            id: 'ppr-timeout-fallback',
            pattern: '^/ppr-timeout-fallback$',
            params: {},
            component: TopLevelPrivateMixedPage as React.ComponentType<Record<string, unknown>>,
            loaders: [pprTimeoutPublicLoader, pprTimeoutPrivateLoader],
          };
        }
        return null;
      },
    };

    const originalSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === 50 && typeof fn === 'function') {
        fn(...args);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return originalSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);

    try {
      const res = await handleSsr(new Request('https://example.com/ppr-timeout-fallback'), {
        manifest,
        serverMemoryCache: memoryCache,
        shellTimeoutMs: 50,
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Reknew-Shell')).toBeNull();
      const html = await res.text();
      expect(html).toContain('Public: <!-- -->pub-ok');
      expect(html).toContain('Private: <!-- -->priv-ok');
      expect(await memoryCache.get('shell:/ppr-timeout-fallback')).toBeNull();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  }, 1500);

  it('streams HYBRID PPR private schema-defaulted loader under rawArgs key', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/ppr-raw-schema-priv') {
          return {
            id: 'ppr-raw-schema-priv',
            pattern: '^/ppr-raw-schema-priv$',
            params: {},
            component: PprRawSchemaMixedPage as React.ComponentType<Record<string, unknown>>,
            loaders: [pprRawSchemaPublicLoader, pprRawSchemaPrivateLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/ppr-raw-schema-priv'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Reknew-Shell')).toBe('1');
    const html = await res.text();
    expect(html).toContain('window.__REKNEW_PUSH__("pprRawSchemaPrivateLoader:{}"');
    expect(html).not.toContain('pprRawSchemaPrivateLoader:{"limit":10}');
    expect(html).toContain('window.__REKNEW_SHELL__ = true;');
    expect(html).toContain('window.__REKNEW_PUSH__("__reknew_stream_end__", true)');
  });

  it('guards shell stream controller against enqueue or close after client cancel during private loader execution', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match(pathname) {
        if (pathname === '/shell-cancel') {
          return {
            id: 'shell-cancel',
            pattern: '^/shell-cancel$',
            params: {},
            component: CancelMixedPage as React.ComponentType<Record<string, unknown>>,
            loaders: [cancelPublicLoader, cancelPrivateLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/shell-cancel'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Reknew-Shell')).toBe('1');

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (reader) {
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      await reader.cancel('client-disconnect');
    }

    await new Promise((r) => setTimeout(r, 80));
  });

  it('falls back to DYNAMIC SSR and warns without caching when a mixed route suspends at the route boundary', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/top-level-private') {
          return {
            id: 'top-level-private',
            pattern: '^/top-level-private$',
            params: {},
            component: TopLevelPrivateMixedPage as React.ComponentType<Record<string, unknown>>,
            loaders: [pprTimeoutPublicLoader, pprTimeoutPrivateLoader],
          };
        }
        return null;
      },
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await handleSsr(new Request('https://example.com/top-level-private'), {
        manifest,
        serverMemoryCache: memoryCache,
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('X-Reknew-Shell')).toBeNull();

      const html = await res.text();
      expect(html).toContain('pub-ok');
      expect(html).toContain('priv-ok');

      expect(await memoryCache.get('shell:/top-level-private')).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain('[reknew] SSR shell');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not invoke SHELL private loader handler when schema.parse throws and streams error envelope', async () => {
    let handlerCalls = 0;
    const pubLoader = serverLoader(async () => ({ title: 'Pub' }), {
      id: 'shellSchemaPubLoader',
      scope: 'public',
      serverStaleTime: 60_000,
    });
    const badSchemaPrivLoader = serverLoader(
      async () => {
        handlerCalls += 1;
        return { secret: 'nope' };
      },
      {
        id: 'shellBadSchemaPrivLoader',
        scope: 'private',
        schema: {
          parse: (): Record<string, never> => {
            throw new Error('Invalid SHELL private args');
          },
        },
      },
    );

    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname: string) =>
        pathname === '/shell-bad-schema'
          ? {
              id: 'shell-bad-schema',
              pattern: '^/shell-bad-schema$',
              params: {},
              component: () => (
                <ShellBadSchemaMixedPage pubLoader={pubLoader} privLoader={badSchemaPrivLoader} />
              ),
              loaders: [pubLoader, badSchemaPrivLoader],
            }
          : null,
    };

    const res = await handleSsr(new Request('https://example.com/shell-bad-schema'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(handlerCalls).toBe(0);
    expect(html).toContain('"$type":"error"');
    expect(html).toContain('Invalid SHELL private args');
  });

  it('attaches synthetic loader and key tags for tagless public head.loader on SHELL cache entries', async () => {
    const taglessHeadLoader = serverLoader(
      async ({ slug }: { slug: string }) => ({ title: slug }),
      {
        id: 'shellTaglessHeadLoader',
        scope: 'public',
        serverStaleTime: 60_000,
      },
    );
    const pubLoader = serverLoader(async () => ({ title: 'Pub' }), {
      id: 'shellTaglessHeadPubLoader',
      scope: 'public',
      serverStaleTime: 60_000,
    });
    const privLoader = serverLoader(async () => ({ secret: 'alice' }), {
      id: 'shellTaglessHeadPrivLoader',
      scope: 'private',
    });

    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname: string) =>
        pathname === '/shell-tagless-head'
          ? {
              id: 'shell-tagless-head',
              pattern: '^/shell-tagless-head$',
              params: {},
              component: () => (
                <ShellBadSchemaMixedPage pubLoader={pubLoader} privLoader={privLoader} />
              ),
              loaders: [pubLoader, privLoader],
              head: createHead(
                taglessHeadLoader,
                () => ({ slug: 'hello' }),
                ({ data }) => ({ title: data.title }),
              ),
            }
          : null,
    };

    const res = await handleSsr(new Request('https://example.com/shell-tagless-head'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res.status).toBe(200);
    await res.text();
    const cached = await memoryCache.get('shell:/shell-tagless-head');
    expect(cached).not.toBeNull();
    expect(cached?.tags).toContain('__rk_loader:shellTaglessHeadLoader');
    expect(cached?.tags).toContain('__rk_key:shellTaglessHeadLoader:{"slug":"hello"}');
  });

  it('produces no unhandledRejection when client cancels DYNAMIC combinedStream mid-stream', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const privLoader = serverLoader(
        async () => {
          await new Promise((r) => setTimeout(r, 50));
          return { text: 'delayed' };
        },
        {
          id: 'dynamicCancelPrivLoader',
          scope: 'private',
        },
      );

      const manifest: RouteManifest = {
        routes: [],
        match: (pathname: string) =>
          pathname === '/dynamic-cancel'
            ? {
                id: 'dynamic-cancel',
                pattern: '^/dynamic-cancel$',
                params: {},
                component: () => <DynamicCancelPage privLoader={privLoader} />,
                loaders: [],
              }
            : null,
      };

      const res = await handleSsr(new Request('https://example.com/dynamic-cancel'), {
        manifest,
        shellCache: 'off',
      });

      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      expect(reader).toBeDefined();
      await reader?.read();
      await reader?.cancel('abort');
      await new Promise((r) => setTimeout(r, 80));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('masks SHELL private loader error messages as Internal Server Error when NODE_ENV is production', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const pubLoader = serverLoader(async () => ({ title: 'Pub' }), {
        id: 'pprMaskPubLoader',
        scope: 'public',
        serverStaleTime: 60_000,
      });
      const privErrLoader = serverLoader(
        async () => {
          throw new Error('SELECT * FROM secret_table failed');
        },
        { id: 'pprMaskPrivLoader', scope: 'private' },
      );

      const manifest: RouteManifest = {
        routes: [],
        match(pathname: string) {
          if (pathname === '/ppr-prod-mask') {
            return {
              id: 'ppr-prod-mask',
              pattern: '/ppr-prod-mask',
              params: {},
              component: () => (
                <div>
                  <span>{pubLoader.read({}).title}</span>
                  <Suspense fallback={<span>Loading...</span>}>
                    <DynamicCancelChild privLoader={privErrLoader} />
                  </Suspense>
                </div>
              ),
              loaders: [pubLoader, privErrLoader],
            };
          }
          return null;
        },
      };

      const res = await handleSsr(new Request('https://example.com/ppr-prod-mask'), {
        manifest,
        serverMemoryCache: createServerMemoryCache(),
        shellCache: 'all',
        shellTimeoutMs: 500,
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Internal Server Error');
      expect(html).not.toContain('secret_table');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});

function DynamicCancelChild({
  privLoader,
}: {
  privLoader: { read: (args: Record<string, never>) => { text: string } };
}) {
  const data = privLoader.read({});
  return <span>{data.text}</span>;
}

function DynamicCancelPage({
  privLoader,
}: {
  privLoader: { read: (args: Record<string, never>) => { text: string } };
}) {
  return (
    <div>
      <h1>Dynamic Shell</h1>
      <Suspense fallback={<span>Loading...</span>}>
        <DynamicCancelChild privLoader={privLoader} />
      </Suspense>
    </div>
  );
}

function ShellBadSchemaPrivChild({
  privLoader,
}: {
  privLoader: { read: (args: Record<string, never>) => { secret: string } };
}) {
  const data = privLoader.read({});
  return <span>{data.secret}</span>;
}

function ShellBadSchemaMixedPage({
  pubLoader,
  privLoader,
}: {
  pubLoader: { read: (args: Record<string, never>) => { title: string } };
  privLoader: { read: (args: Record<string, never>) => { secret: string } };
}) {
  const pub = pubLoader.read({});
  return (
    <div>
      <h1>{pub.title}</h1>
      <Suspense fallback={<span>Loading...</span>}>
        <ShellBadSchemaPrivChild privLoader={privLoader} />
      </Suspense>
    </div>
  );
}

const cancelPublicLoader = serverLoader(async () => ({ title: 'Cancel Public' }), {
  id: 'cancelPublicLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

const cancelPrivateLoader = serverLoader(
  async () => {
    await new Promise((r) => setTimeout(r, 50));
    return { secret: 'delayed-data' };
  },
  {
    id: 'cancelPrivateLoader',
    scope: 'private',
  },
);

function CancelPrivateChild() {
  const priv = cancelPrivateLoader.read({});
  return <span>{priv.secret}</span>;
}

function CancelMixedPage() {
  const pub = cancelPublicLoader.read({});
  return (
    <div>
      <h1>{pub.title}</h1>
      <Suspense fallback={<span>Loading...</span>}>
        <CancelPrivateChild />
      </Suspense>
    </div>
  );
}

const pprTimeoutPublicLoader = serverLoader(async () => ({ val: 'pub-ok' }), {
  id: 'pprTimeoutPublicLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

const pprTimeoutPrivateLoader = serverLoader(async () => ({ val: 'priv-ok' }), {
  id: 'pprTimeoutPrivateLoader',
  scope: 'private',
});

function TopLevelPrivateMixedPage() {
  const pub = pprTimeoutPublicLoader.read({});
  const priv = pprTimeoutPrivateLoader.read({});
  return (
    <div>
      <span>Public: {pub.val}</span>
      <span>Private: {priv.val}</span>
    </div>
  );
}

const pprRawSchemaPublicLoader = serverLoader(async () => ({ title: 'PPR Raw' }), {
  id: 'pprRawSchemaPublicLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

const pprRawSchemaPrivateLoader = Object.assign(
  serverLoader(async (args: { limit?: number }) => ({ limit: args.limit ?? 10 }), {
    id: 'pprRawSchemaPrivateLoader',
    scope: 'private',
    schema: {
      parse: (raw: unknown) => {
        const obj = (raw ?? {}) as { limit?: number };
        return { limit: obj.limit ?? 10 };
      },
    },
  }),
  { argsSource: 'none' as const },
);

function PprRawSchemaPrivateChild() {
  const data = pprRawSchemaPrivateLoader.read({} as { limit: number });
  return <span>Limit: {data.limit}</span>;
}

function PprRawSchemaMixedPage() {
  const pub = pprRawSchemaPublicLoader.read({});
  return (
    <div>
      <h1>{pub.title}</h1>
      <Suspense fallback={<span>Loading...</span>}>
        <PprRawSchemaPrivateChild />
      </Suspense>
    </div>
  );
}

const serverlessUnhoistedPrivLoader = serverLoader(async () => ({ role: 'member' }), {
  id: 'serverlessUnhoistedPrivLoader',
  scope: 'private',
});

function ServerlessUnhoistedPage() {
  const data = serverlessUnhoistedPrivLoader.read({});
  return <div>Role: {data.role}</div>;
}
