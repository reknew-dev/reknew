import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  createEdgeHandler,
  resolveBootstrapAssets,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/index';
import type { RouteManifest } from '../../packages/reknew/src/types';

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
});
