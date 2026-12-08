import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  createEdgeHandler,
  createTag,
  detectRuntimeMode,
  getRequestContext,
  invalidate,
  resolveBootstrapAssets,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/index';
import type {
  MatchedApiRoute,
  RouteManifest,
  ServerCacheEntry,
  ServerCacheStoreAdapter,
} from '../../packages/reknew/src/types';

const edgeApiMeHandlers = {
  GET: () => {
    const ctx = getRequestContext();
    return Response.json({
      user: ctx?.getSessionUser(),
      note: ctx?.get?.('mw_note'),
    });
  },
};

function EdgeMiddlewareSsrPage() {
  return React.createElement('h1', null, 'Protected Page');
}

const lazyStaticProbeLoader = serverLoader(async () => ({ ok: true }), {
  id: 'lazyStaticProbeLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

function LazyStaticPage() {
  lazyStaticProbeLoader.read();
  return React.createElement('h1', null, 'Static OK');
}

const lazyPrivateProbeLoader = serverLoader(
  async () => {
    const user = getRequestContext()?.getSessionUser<{ id: string }>();
    return { userId: user?.id ?? 'anon' };
  },
  { id: 'lazyPrivateProbeLoader', scope: 'private' },
);

function LazyPrivatePage() {
  const data = lazyPrivateProbeLoader.read();
  return React.createElement('p', null, `User:${data.userId}`);
}

const mwPrivateLoader = serverLoader(
  async () => {
    const ctx = getRequestContext();
    return {
      tenant: ctx?.get?.('tenant') ?? null,
      requestId: ctx?.requestId ?? null,
    };
  },
  { id: 'mwPropagatedPrivateLoader', scope: 'private' },
);

function MwSsrPage() {
  const data = mwPrivateLoader.read({});
  return React.createElement(
    'div',
    { 'data-testid': 'mw-ssr' },
    `${String(data.tenant)}|${String(data.requestId)}`,
  );
}

const edgeApiItemsHandlers = {
  GET: async (
    _req: Request,
    ctx: { params: Record<string, string>; searchParams: URLSearchParams },
  ) => Response.json({ id: ctx.params.id, filter: ctx.searchParams.get('filter') }),
  POST: async (req: Request, ctx: { params: Record<string, string> }) => {
    const payload = await req.json();
    return Response.json({ created: true, id: ctx.params.id, payload }, { status: 201 });
  },
};

const edgeGreetingLoader = serverLoader(async () => ({ message: 'Edge Hello' }), {
  id: 'edgeGreetingLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

const edgeUpdateAction = serverAction(async (args: { text: string }) => ({ saved: args.text }), {
  id: 'edgeUpdateAction',
});

function EdgeHomePage() {
  const greeting = edgeGreetingLoader.read({});
  return React.createElement('h1', null, greeting.message);
}

let shellPublicCalls = 0;
let shellPrivateCalls = 0;

const edgeShellPubLoader = serverLoader(
  async () => {
    shellPublicCalls++;
    return { pub: shellPublicCalls };
  },
  { id: 'edgeShellPub', scope: 'public', serverStaleTime: 60_000 },
);

const edgeShellPrivLoader = serverLoader(
  async () => {
    shellPrivateCalls++;
    return { priv: shellPrivateCalls };
  },
  { id: 'edgeShellPriv', scope: 'private' },
);

function EdgeMixedPrivPart() {
  const priv = edgeShellPrivLoader.read({});
  return React.createElement('span', null, String(priv.priv));
}

function EdgeMixedPage() {
  const pub = edgeShellPubLoader.read({});
  return React.createElement(
    'div',
    null,
    `${pub.pub}:`,
    React.createElement(
      React.Suspense,
      { fallback: '...' },
      React.createElement(EdgeMixedPrivPart),
    ),
  );
}

describe('Web Standards edge adapter and Vite manifest asset resolution', () => {
  it('resolves entry bootstrapModules and deduplicates nested CSS imports without infinite loops', () => {
    const viteManifest = {
      'virtual:reknew/client-entry': {
        file: 'assets/client-entry-abc123.js',
        css: ['assets/main-111.css'],
        imports: ['_vendor-chunk.js', '_shared-ui.js'],
        isEntry: true,
      },
      '_vendor-chunk.js': {
        file: 'assets/vendor-xyz.js',
        css: ['assets/vendor-222.css', 'assets/main-111.css'],
        imports: ['_shared-ui.js'],
      },
      '_shared-ui.js': {
        file: 'assets/shared-ui-789.js',
        css: ['assets/shared-333.css'],
        imports: ['virtual:reknew/client-entry'],
      },
    };

    const assets = resolveBootstrapAssets(viteManifest, 'virtual:reknew/client-entry');
    expect(assets.bootstrapModules).toEqual(['/assets/client-entry-abc123.js']);
    expect(assets.stylesheets).toEqual([
      '/assets/main-111.css',
      '/assets/vendor-222.css',
      '/assets/shared-333.css',
    ]);
  });

  it('handles public loader, action (maxBodyBytes + resolvePostActionContext), and SSR HTML with stylesheets and bootstrapModules', async () => {
    const viteManifest = {
      'virtual:reknew/client-entry': {
        file: 'assets/entry-edge.js',
        css: ['assets/app-edge.css'],
        isEntry: true,
      },
    };

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'edge-home',
            pattern: '^/$',
            params: {},
            component: EdgeHomePage as React.ComponentType<Record<string, unknown>>,
            loaders: [edgeGreetingLoader],
          };
        }
        return null;
      },
    };

    const handler = createEdgeHandler({
      manifest,
      loaders: { edgeGreetingLoader },
      actions: { edgeUpdateAction },
      viteManifest,
      clientEntryKey: 'virtual:reknew/client-entry',
      maxBodyBytes: 64,
      resolvePostActionContext: async () => ({
        userScope: 'hmac_edge_user',
      }),
    });

    const ssrRes = await handler.fetch(new Request('https://edge.example.com/'));
    expect(ssrRes.status).toBe(200);
    const ssrHtml = await ssrRes.text();
    expect(ssrHtml).toContain('Edge Hello');
    expect(ssrHtml).toContain('<link rel="stylesheet" href="/assets/app-edge.css"/>');
    expect(ssrHtml).toContain('/assets/entry-edge.js');

    const loaderRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/loader/edgeGreetingLoader?args=%7B%7D', {
        headers: { 'X-Reknew-Request': '1' },
      }),
    );
    expect(loaderRes.status).toBe(200);
    const loaderJson = (await loaderRes.json()) as { data: { message: string } };
    expect(loaderJson.data).toEqual({ message: 'Edge Hello' });

    const oversizeActionRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/action/edgeUpdateAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: { text: 'a'.repeat(100) } }),
      }),
    );
    expect(oversizeActionRes.status).toBe(413);

    const okActionRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/action/edgeUpdateAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: { text: 'ok' } }),
      }),
    );
    expect(okActionRes.status).toBe(200);
    const actionJson = (await okActionRes.json()) as {
      actionResult: { saved: string };
      userScope?: string;
    };
    expect(actionJson.actionResult).toEqual({ saved: 'ok' });
    expect(actionJson.userScope).toBe('hmac_edge_user');
  });

  it('forwards shellCache static-only and off modes through createEdgeHandler', async () => {
    shellPublicCalls = 0;
    shellPrivateCalls = 0;

    const mixedManifest: RouteManifest = {
      routes: [
        {
          id: 'mixed',
          pattern: '/mixed',
          component: EdgeMixedPage,
          loaders: [edgeShellPubLoader, edgeShellPrivLoader],
        },
      ],
      match: (pathname: string) =>
        pathname === '/mixed'
          ? {
              id: 'mixed',
              pattern: '/mixed',
              params: {},
              component: EdgeMixedPage,
              loaders: [edgeShellPubLoader, edgeShellPrivLoader],
            }
          : null,
    };

    const staticOnlyHandler = createEdgeHandler({
      manifest: mixedManifest,
      loaders: { edgeShellPub: edgeShellPubLoader, edgeShellPriv: edgeShellPrivLoader },
      secrets: ['edge-shell-secret'],
      shellCache: 'static-only',
    });

    const firstRes = await staticOnlyHandler.fetch(new Request('https://edge.example.com/mixed'));
    expect(firstRes.status).toBe(200);
    expect(await firstRes.text()).toContain('1:<!--$--><span>1</span>');

    const secondRes = await staticOnlyHandler.fetch(new Request('https://edge.example.com/mixed'));
    expect(secondRes.status).toBe(200);
    expect(await secondRes.text()).toContain('1:<!--$--><span>2</span>');

    const offHandler = createEdgeHandler({
      manifest: mixedManifest,
      loaders: { edgeShellPub: edgeShellPubLoader, edgeShellPriv: edgeShellPrivLoader },
      secrets: ['edge-shell-secret'],
      shellCache: 'off',
    });

    const thirdRes = await offHandler.fetch(new Request('https://edge.example.com/mixed'));
    expect(thirdRes.status).toBe(200);
    expect(await thirdRes.text()).toContain('2:<!--$--><span>3</span>');
  });

  it('derives identical HMAC userScope across SSR, private-batch, and action endpoints when only getSessionUser and secrets are provided', async () => {
    const privLoader = serverLoader(async () => ({ ok: true }), {
      id: 'edgeHmacPrivLoader',
      scope: 'private',
    });

    const handler = createEdgeHandler({
      manifest: {
        routes: [
          {
            id: 'home',
            pattern: '/',
            component: () => React.createElement('h1', null, 'Edge Priv'),
            loaders: [privLoader],
          },
        ],
        match: (pathname: string) =>
          pathname === '/'
            ? {
                id: 'home',
                pattern: '/',
                params: {},
                component: () => React.createElement('h1', null, 'Edge Priv'),
                loaders: [privLoader],
              }
            : null,
      },
      loaders: { edgeGreetingLoader, edgeHmacPrivLoader: privLoader },
      actions: { edgeUpdateAction },
      getSessionUser: () => ({ id: 'u42' }),
      secrets: ['shared-secret'],
    });

    const ssrRes = await handler.fetch(new Request('https://edge.example.com/'));
    expect(ssrRes.status).toBe(200);
    const ssrHtml = await ssrRes.text();
    const ssrCacheMatch = ssrHtml.match(
      /<script[^>]*id="__REKNEW_CACHE__"[^>]*>([\s\S]*?)<\/script>/,
    );
    expect(ssrCacheMatch?.[1]).toBeTruthy();
    const ssrPayload = JSON.parse(ssrCacheMatch?.[1] ?? '{}') as { userScope?: string };
    expect(ssrPayload.userScope).toMatch(/^hmac_/);

    const batchRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/private-batch', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-reknew-request': '1',
          origin: 'https://edge.example.com',
        },
        body: JSON.stringify({
          loaders: [{ loaderId: 'edgeHmacPrivLoader', args: {} }],
        }),
      }),
    );
    expect(batchRes.status).toBe(200);
    const batchPayload = (await batchRes.json()) as { userScope?: string };
    expect(batchPayload.userScope).toBe(ssrPayload.userScope);

    const actionRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/action/edgeUpdateAction', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-reknew-request': '1',
          origin: 'https://edge.example.com',
        },
        body: JSON.stringify({ args: { text: 'hello' } }),
      }),
    );
    expect(actionRes.status).toBe(200);
    const actionPayload = (await actionRes.json()) as { userScope?: string };
    expect(actionPayload.userScope).toBe(ssrPayload.userScope);
  });

  it('skips getSessionUser on public loader RPC and catches unhandled handler exceptions with 500', async () => {
    const getSessionUser = vi.fn(() => ({ id: 'u1' }));
    const crashingAction = serverAction(
      async () => {
        throw new Error('Unhandled action crash');
      },
      { id: 'edgeCrashingAction' },
    );

    const handler = createEdgeHandler({
      manifest: {
        routes: [],
        match: () => {
          throw new Error('Unhandled manifest crash');
        },
      },
      loaders: { edgeGreetingLoader },
      actions: { edgeCrashingAction: crashingAction },
      getSessionUser,
      secrets: ['edge-secret'],
    });

    const pubRes = await handler.fetch(
      new Request(
        `https://edge.example.com/_reknew/loader/edgeGreetingLoader?args=${encodeURIComponent('{}')}`,
      ),
    );
    expect(pubRes.status).toBe(200);
    expect(getSessionUser).toHaveBeenCalledTimes(0);

    const errRes = await handler.fetch(new Request('https://edge.example.com/boom'));
    expect(errRes.status).toBe(500);
    expect(await errRes.text()).toBe('Internal Server Error');
  });

  it('dispatches matched API routes for GET, POST, and 405 before falling through to SSR', async () => {
    const handler = createEdgeHandler({
      manifest: {
        routes: [],
        match: () => null,
        apiRoutes: [
          {
            id: 'api-items-id',
            pattern: '/api/items/:id',
            handlers: edgeApiItemsHandlers,
          },
        ],
        matchApi: (pathname: string): MatchedApiRoute | null => {
          const m = /^\/api\/items\/([^/]+)$/.exec(pathname);
          if (!m?.[1]) {
            return null;
          }
          return {
            id: 'api-items-id',
            pattern: '/api/items/:id',
            params: { id: m[1] },
            handlers: edgeApiItemsHandlers,
          };
        },
      },
      secrets: ['edge-api-secret'],
    });

    const getRes = await handler.fetch(
      new Request('https://edge.example.com/api/items/99?filter=active'),
    );
    expect(getRes.status).toBe(200);
    await expect(getRes.json()).resolves.toEqual({ id: '99', filter: 'active' });

    const postRes = await handler.fetch(
      new Request('https://edge.example.com/api/items/99', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'widget' }),
      }),
    );
    expect(postRes.status).toBe(201);
    await expect(postRes.json()).resolves.toEqual({
      created: true,
      id: '99',
      payload: { name: 'widget' },
    });

    const delRes = await handler.fetch(
      new Request('https://edge.example.com/api/items/99', { method: 'DELETE' }),
    );
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('Allow')).toBe('GET, HEAD, POST, OPTIONS');
  });

  it('runs manifest.middleware to redirect /protected, propagate setSessionUser to /api/me, and avoid duplicate getSessionUser in SSR', async () => {
    const getSessionUserSpy = vi.fn(() => undefined);
    const handler = createEdgeHandler({
      manifest: {
        routes: [
          {
            id: 'protected-ssr',
            pattern: '/protected-ok',
            component: EdgeMiddlewareSsrPage,
            loaders: [],
          },
        ],
        match: (pathname: string) =>
          pathname === '/protected-ok'
            ? {
                id: 'protected-ssr',
                pattern: '/protected-ok',
                params: {},
                component: EdgeMiddlewareSsrPage,
                loaders: [],
              }
            : null,
        apiRoutes: [
          {
            id: 'api-me',
            pattern: '/api/me',
            handlers: edgeApiMeHandlers,
          },
        ],
        matchApi: (pathname: string): MatchedApiRoute | null =>
          pathname === '/api/me'
            ? {
                id: 'api-me',
                pattern: '/api/me',
                params: {},
                handlers: edgeApiMeHandlers,
              }
            : null,
        middleware: {
          config: { matcher: ['/protected', '/protected-ok', '/api/me'] },
          handler: async (request, mwCtx) => {
            const url = new URL(request.url);
            if (url.pathname === '/protected') {
              return Response.redirect('https://edge.example.com/login', 302);
            }
            mwCtx.setSessionUser({ id: 'u7' });
            mwCtx.set('mw_note', 'verified');
            mwCtx.setResponseHeader('X-Mw', '1');
            return mwCtx.next();
          },
        },
      },
      getSessionUser: getSessionUserSpy,
      secrets: ['edge-mw-secret'],
    });

    const redirectRes = await handler.fetch(new Request('https://edge.example.com/protected'));
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('Location')).toBe('https://edge.example.com/login');

    const meRes = await handler.fetch(new Request('https://edge.example.com/api/me'));
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get('X-Mw')).toBe('1');
    await expect(meRes.json()).resolves.toEqual({
      user: { id: 'u7' },
      note: 'verified',
    });

    getSessionUserSpy.mockClear();
    const ssrRes = await handler.fetch(new Request('https://edge.example.com/protected-ok'));
    expect(ssrRes.status).toBe(200);
    expect(ssrRes.headers.get('X-Mw')).toBe('1');
    expect(getSessionUserSpy).toHaveBeenCalledTimes(0);
  });

  it('auto-detects serverless vs stateful mode via detectRuntimeMode and honors REKNEW_MODE / REKNEW_SECRET env vars', async () => {
    const prevVercel = process.env.VERCEL;
    const prevReknewMode = process.env.REKNEW_MODE;
    const prevReknewSecret = process.env.REKNEW_SECRET;
    try {
      delete process.env.VERCEL;
      delete process.env.REKNEW_MODE;
      delete process.env.REKNEW_SECRET;

      expect(detectRuntimeMode()).toBe('stateful');

      process.env.VERCEL = '1';
      expect(detectRuntimeMode()).toBe('serverless');

      process.env.REKNEW_MODE = 'stateful';
      expect(detectRuntimeMode()).toBe('stateful');

      delete process.env.REKNEW_MODE;

      let publicRuns = 0;
      const serverlessProbeLoader = serverLoader(
        async () => {
          publicRuns += 1;
          return { count: publicRuns };
        },
        { id: 'edgeEnvModeProbeLoader', scope: 'public', serverStaleTime: 60_000 },
      );

      process.env.REKNEW_SECRET = 'env-provided-hmac-secret';
      const handler = createEdgeHandler({
        manifest: {
          routes: [
            {
              id: 'env-probe',
              pattern: '/env-probe',
              component: () => {
                const d = serverlessProbeLoader.read({});
                return React.createElement('div', null, `runs:${d.count}`);
              },
              loaders: [serverlessProbeLoader],
            },
          ],
          match: (pathname: string) =>
            pathname === '/env-probe'
              ? {
                  id: 'env-probe',
                  pattern: '/env-probe',
                  params: {},
                  component: () => {
                    const d = serverlessProbeLoader.read({});
                    return React.createElement('div', null, `runs:${d.count}`);
                  },
                  loaders: [serverlessProbeLoader],
                }
              : null,
        },
        getSessionUser: () => ({ id: 'env-user-42' }),
      });

      const res1 = await handler.fetch(
        new Request(
          `https://edge.example.com/_reknew/loader/edgeEnvModeProbeLoader?args=${encodeURIComponent('{}')}`,
        ),
      );
      expect(res1.status).toBe(200);
      const res2 = await handler.fetch(
        new Request(
          `https://edge.example.com/_reknew/loader/edgeEnvModeProbeLoader?args=${encodeURIComponent('{}')}`,
        ),
      );
      expect(res2.status).toBe(200);
      expect(publicRuns).toBe(2);

      const batchRes = await handler.fetch(
        new Request('https://edge.example.com/_reknew/private-batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-reknew-request': '1',
          },
          body: JSON.stringify({
            loaders: [{ loaderId: 'edgeEnvModeProbeLoader', args: {} }],
          }),
        }),
      );
      expect(batchRes.status).toBe(200);
      const batchJson = (await batchRes.json()) as { userScope?: string };
      expect(batchJson.userScope).toMatch(/^hmac_/);
    } finally {
      if (prevVercel === undefined) {
        delete process.env.VERCEL;
      } else {
        process.env.VERCEL = prevVercel;
      }
      if (prevReknewMode === undefined) {
        delete process.env.REKNEW_MODE;
      } else {
        process.env.REKNEW_MODE = prevReknewMode;
      }
      if (prevReknewSecret === undefined) {
        delete process.env.REKNEW_SECRET;
      } else {
        process.env.REKNEW_SECRET = prevReknewSecret;
      }
    }
  });

  it('propagates middleware locals and requestId to SSR private loaders, private-batch, and serverAction while isolating public loaders', async () => {
    let mwCapturedReqId = '';

    const mwPublicLoader = serverLoader(
      async () => {
        const ctx = getRequestContext();
        let blocked = false;
        try {
          ctx?.get?.('tenant');
        } catch (err) {
          blocked = err instanceof Error && err.name === 'PublicLoaderSecurityError';
        }
        return {
          blocked,
          requestId: ctx?.requestId ?? null,
        };
      },
      { id: 'mwPropagatedPublicLoader', scope: 'public' },
    );

    const mwTestAction = serverAction(
      async () => {
        const ctx = getRequestContext();
        return {
          tenant: ctx?.get?.('tenant') ?? null,
          requestId: ctx?.requestId ?? null,
        };
      },
      { id: 'mwPropagatedAction' },
    );

    const mwManifest: RouteManifest = {
      routes: [
        {
          id: 'mw-ssr',
          pattern: '/mw-ssr',
          component: MwSsrPage,
          loaders: [mwPrivateLoader],
        },
      ],
      match: (pathname: string) =>
        pathname === '/mw-ssr'
          ? {
              id: 'mw-ssr',
              pattern: '/mw-ssr',
              params: {},
              component: MwSsrPage,
              loaders: [mwPrivateLoader],
            }
          : null,
      middleware: {
        config: { matcher: ['/mw-ssr', '/_reknew/:path*'] },
        handler: async (_req, mwCtx) => {
          mwCapturedReqId = mwCtx.requestId;
          mwCtx.set('tenant', 'acme');
          return await mwCtx.next();
        },
      },
    };

    const handler = createEdgeHandler({
      manifest: mwManifest,
      loaders: {
        mwPropagatedPrivateLoader: mwPrivateLoader,
        mwPropagatedPublicLoader: mwPublicLoader,
      },
      actions: {
        mwPropagatedAction: mwTestAction,
      },
      secrets: ['mw-test-secret'],
    });

    const ssrRes = await handler.fetch(new Request('https://edge.example.com/mw-ssr'));
    expect(ssrRes.status).toBe(200);
    const ssrHtml = await ssrRes.text();
    expect(ssrHtml).toContain(`acme|${mwCapturedReqId}`);

    const batchRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/private-batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Reknew-Request': '1',
        },
        body: JSON.stringify({
          loaders: [{ loaderId: 'mwPropagatedPrivateLoader', args: {} }],
        }),
      }),
    );
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as {
      updated: Record<string, { data: { tenant: string | null; requestId: string | null } }>;
    };
    const batchEntry = Object.values(batchJson.updated)[0];
    expect(batchEntry?.data).toEqual({
      tenant: 'acme',
      requestId: mwCapturedReqId,
    });

    const actionRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/action/mwPropagatedAction', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Reknew-Request': '1',
        },
        body: JSON.stringify({ args: {} }),
      }),
    );
    expect(actionRes.status).toBe(200);
    const actionJson = (await actionRes.json()) as {
      actionResult: { tenant: string | null; requestId: string | null };
    };
    expect(actionJson.actionResult).toEqual({
      tenant: 'acme',
      requestId: mwCapturedReqId,
    });

    const pubRes = await handler.fetch(
      new Request(
        `https://edge.example.com/_reknew/loader/mwPropagatedPublicLoader?args=${encodeURIComponent('{}')}`,
        {
          headers: { 'X-Reknew-Request': '1' },
        },
      ),
    );
    expect(pubRes.status).toBe(200);
    const pubJson = (await pubRes.json()) as { data: { blocked: boolean } };
    expect(pubJson.data.blocked).toBe(true);
  });

  it('uses cache.storeAdapter in serverless mode inside createEdgeHandler', async () => {
    const backedMap = new Map<string, ServerCacheEntry>();
    const storeAdapter: ServerCacheStoreAdapter = {
      get: vi.fn(async (key) => backedMap.get(key) ?? null),
      set: vi.fn(async (key, entry) => {
        backedMap.set(key, entry);
      }),
      delete: vi.fn(async (key) => {
        backedMap.delete(key);
      }),
      invalidateTags: vi.fn(async () => {}),
    };
    let executions = 0;
    const storeBackedLoader = serverLoader(
      async () => {
        executions += 1;
        return { count: executions };
      },
      { id: 'edgeStoreBackedLoader', scope: 'public', serverStaleTime: 60_000 },
    );

    const handler = createEdgeHandler({
      manifest: { routes: [], match: () => null },
      loaders: { edgeStoreBackedLoader: storeBackedLoader },
      mode: 'serverless',
      cache: { storeAdapter },
    });

    const first = await handler.fetch(
      new Request(
        `https://edge.example.com/_reknew/loader/edgeStoreBackedLoader?args=${encodeURIComponent('{}')}`,
      ),
    );
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({ data: { count: 1 } });
    expect(storeAdapter.set).toHaveBeenCalledTimes(1);

    const second = await handler.fetch(
      new Request(
        `https://edge.example.com/_reknew/loader/edgeStoreBackedLoader?args=${encodeURIComponent('{}')}`,
      ),
    );
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toMatchObject({ data: { count: 1 } });
    expect(storeAdapter.get).toHaveBeenCalled();
    expect(executions).toBe(1);
  });

  it('skips getSessionUser when middleware only adds headers on a static route', async () => {
    const getSessionUserSpy = vi.fn(() => ({ id: 'u-static' }));

    const handler = createEdgeHandler({
      manifest: {
        routes: [
          {
            id: 'static-with-mw',
            pattern: '/static-with-mw',
            component: LazyStaticPage,
            loaders: [lazyStaticProbeLoader],
          },
        ],
        match: (pathname: string) =>
          pathname === '/static-with-mw'
            ? {
                id: 'static-with-mw',
                pattern: '/static-with-mw',
                params: {},
                component: LazyStaticPage,
                loaders: [lazyStaticProbeLoader],
              }
            : null,
        middleware: {
          handler: async (_req, mwCtx) => {
            mwCtx.setResponseHeader('X-Mw-Static', 'ok');
            return await mwCtx.next();
          },
        },
      },
      loaders: { lazyStaticProbeLoader },
      getSessionUser: getSessionUserSpy,
    });

    const firstRes = await handler.fetch(new Request('https://edge.example.com/static-with-mw'));
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get('X-Mw-Static')).toBe('ok');

    getSessionUserSpy.mockClear();
    const secondRes = await handler.fetch(new Request('https://edge.example.com/static-with-mw'));
    expect(secondRes.status).toBe(200);
    expect(secondRes.headers.get('X-Mw-Static')).toBe('ok');
    expect(getSessionUserSpy).toHaveBeenCalledTimes(0);
  });

  it('invokes getSessionUser at most once when middleware calls resolveSessionUser before a private SSR loader', async () => {
    const getSessionUserSpy = vi.fn(async () => ({ id: 'u99' }));

    const handler = createEdgeHandler({
      manifest: {
        routes: [
          {
            id: 'private-with-mw',
            pattern: '/private-with-mw',
            component: LazyPrivatePage,
            loaders: [lazyPrivateProbeLoader],
          },
        ],
        match: (pathname: string) =>
          pathname === '/private-with-mw'
            ? {
                id: 'private-with-mw',
                pattern: '/private-with-mw',
                params: {},
                component: LazyPrivatePage,
                loaders: [lazyPrivateProbeLoader],
              }
            : null,
        middleware: {
          handler: async (_req, mwCtx) => {
            const user = await mwCtx.resolveSessionUser<{ id: string }>();
            if (user?.id) {
              mwCtx.setResponseHeader('X-Mw-User', user.id);
            }
            return await mwCtx.next();
          },
        },
      },
      loaders: { lazyPrivateProbeLoader },
      getSessionUser: getSessionUserSpy,
      secrets: ['lazy-mw-secret'],
    });

    const res = await handler.fetch(new Request('https://edge.example.com/private-with-mw'));
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Mw-User')).toBe('u99');
    expect(await res.text()).toContain('User:u99');
    expect(getSessionUserSpy).toHaveBeenCalledTimes(1);
  });
});

const articlesTag = createTag(() => 'articles');

const platformArticlesLoader = serverLoader(async () => ({ items: ['a1', 'a2'] }), {
  id: 'platformArticlesLoader',
  scope: 'public',
  serverStaleTime: 60_000,
  cacheTag: () => [articlesTag()],
});

const platformInvalidateAction = serverAction(
  async () => {
    invalidate('articles');
    return { ok: true };
  },
  { id: 'platformInvalidateAction' },
);

const platformApiHandlers = {
  POST: () => {
    invalidate('articles');
    return Response.json({ purged: true });
  },
};

function PlatformArticlesPage() {
  const data = platformArticlesLoader.read();
  return React.createElement('p', null, `Count:${data.items.length}`);
}

describe('PlatformAdapter integration in createEdgeHandler', () => {
  it('propagates platform.cacheStore and platform.formatCdnHeaders to STATIC SSR and public loader responses', async () => {
    const storeBacking = new Map<string, ServerCacheEntry>();
    const cacheSetSpy = vi.fn(async (key: string, entry: ServerCacheEntry) => {
      storeBacking.set(key, entry);
    });
    const cacheStore: ServerCacheStoreAdapter = {
      get: async (key) => storeBacking.get(key) ?? null,
      set: cacheSetSpy,
      delete: async (key) => {
        storeBacking.delete(key);
      },
      deleteByPrefix: async () => {},
      invalidateTags: async () => {},
    };
    const formatCdnHeadersSpy = vi.fn(
      ({ tags }: { sMaxAgeSeconds: number; swrSeconds?: number; tags: string[] }) => ({
        'X-Test-Tag': tags.join(','),
      }),
    );

    const handler = createEdgeHandler({
      mode: 'serverless',
      secrets: ['platform-secret'],
      platform: {
        name: 'test-platform',
        cacheStore,
        formatCdnHeaders: formatCdnHeadersSpy,
      },
      manifest: {
        routes: [
          {
            id: 'platform-articles',
            pattern: '/articles',
            component: PlatformArticlesPage,
            loaders: [platformArticlesLoader],
          },
        ],
        match: (pathname: string) =>
          pathname === '/articles'
            ? {
                id: 'platform-articles',
                pattern: '/articles',
                params: {},
                component: PlatformArticlesPage,
                loaders: [platformArticlesLoader],
              }
            : null,
      },
      loaders: { platformArticlesLoader },
    });

    const ssrRes = await handler.fetch(new Request('https://edge.example.com/articles'));
    expect(ssrRes.status).toBe(200);
    expect(ssrRes.headers.get('X-Test-Tag')).toBe('articles');
    expect(cacheSetSpy).toHaveBeenCalled();

    const loaderRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/loader/platformArticlesLoader', {
        headers: {
          'X-Reknew-Request': '1',
          Origin: 'https://edge.example.com',
        },
      }),
    );
    expect(loaderRes.status).toBe(200);
    expect(loaderRes.headers.get('X-Test-Tag')).toBe('articles');
  });

  it('invokes both cacheStore.invalidateTags and platform.purgeCdnTags on API and serverAction invalidation', async () => {
    const invalidateTagsSpy = vi.fn(async () => {});
    const purgeCdnTagsSpy = vi.fn(async () => {});
    const cacheStore: ServerCacheStoreAdapter = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      deleteByPrefix: async () => {},
      invalidateTags: invalidateTagsSpy,
    };

    const handler = createEdgeHandler({
      mode: 'serverless',
      secrets: ['platform-secret'],
      platform: {
        name: 'test-platform',
        cacheStore,
        purgeCdnTags: purgeCdnTagsSpy,
      },
      manifest: {
        routes: [],
        apiRoutes: [
          {
            id: 'api-purge',
            pattern: '/api/purge',
            handlers: platformApiHandlers,
          },
        ],
        match: () => null,
        matchApi: (pathname: string) =>
          pathname === '/api/purge'
            ? {
                id: 'api-purge',
                pattern: '/api/purge',
                params: {},
                handlers: platformApiHandlers,
              }
            : null,
      },
      actions: { platformInvalidateAction },
    });

    const apiRes = await handler.fetch(
      new Request('https://edge.example.com/api/purge', {
        method: 'POST',
        headers: { Origin: 'https://edge.example.com' },
      }),
    );
    expect(apiRes.status).toBe(200);
    expect(invalidateTagsSpy).toHaveBeenCalledWith(['articles']);
    expect(purgeCdnTagsSpy).toHaveBeenCalledWith(['articles']);

    invalidateTagsSpy.mockClear();
    purgeCdnTagsSpy.mockClear();

    const actionRes = await handler.fetch(
      new Request('https://edge.example.com/_reknew/action/platformInvalidateAction', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Reknew-Request': '1',
          Origin: 'https://edge.example.com',
        },
        body: JSON.stringify({}),
      }),
    );
    expect(actionRes.status).toBe(200);
    expect(invalidateTagsSpy).toHaveBeenCalledWith(['articles']);
    expect(purgeCdnTagsSpy).toHaveBeenCalledWith(['articles']);
  });
});

function SpecialArticlesPage({ searchParams }: { searchParams?: URLSearchParams }) {
  return React.createElement('p', null, `Special:${searchParams?.get('src') ?? 'none'}`);
}

describe('Middleware rewrite support in createEdgeHandler', () => {
  it('internally rewrites /promo to /articles/special?src=promo and renders with HTTP 200', async () => {
    const handler = createEdgeHandler({
      manifest: {
        routes: [
          {
            id: 'articles-special',
            pattern: '/articles/special',
            component: SpecialArticlesPage,
          },
        ],
        match: (pathname: string) =>
          pathname === '/articles/special'
            ? {
                id: 'articles-special',
                pattern: '/articles/special',
                params: {},
                component: SpecialArticlesPage,
              }
            : null,
        middleware: {
          handler: async (req, mwCtx) => {
            if (new URL(req.url).pathname === '/promo') {
              return mwCtx.rewrite('/articles/special?src=promo');
            }
            return mwCtx.next();
          },
        },
      },
    });

    const res = await handler.fetch(new Request('https://edge.example.com/promo'));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Special:promo');
  });
});
