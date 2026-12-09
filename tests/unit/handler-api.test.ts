import { describe, expect, it, vi } from 'vitest';
import {
  createServerMemoryCache,
  createTag,
  getRequestContext,
  handleApiRoute,
  invalidate,
  serverLoader,
} from '../../packages/reknew/src/server';
import type { MatchedApiRoute, RouteManifest } from '../../packages/reknew/src/types';

const sessionPostHandler = () => {
  getRequestContext()?.setCookie?.('api_sid', 'v1', { httpOnly: true });
  return Response.redirect('https://example.com/done', 302);
};

const healthGetHandler = async () => Response.json({ ok: true });

const profileGetHandler = async () => {
  const user = await getRequestContext()?.resolveSessionUserAsync?.();
  return Response.json({ user: user ?? null });
};

function createRevalidateHandler(
  tagFactory: () => string,
  loader: ReturnType<typeof serverLoader>,
) {
  return async () => {
    invalidate(tagFactory());
    invalidate(loader);
    return Response.json({ revalidated: true });
  };
}

function createApiTestManifest(): RouteManifest {
  return {
    routes: [],
    match: () => null,
    apiRoutes: [
      {
        id: 'api-post-by-id',
        pattern: '/api/posts/:id',
        handlers: {
          GET: async (_req, ctx) =>
            Response.json({
              id: ctx.params.id,
              sort: ctx.searchParams.get('sort'),
            }),
          POST: async (req, ctx) => {
            const body = await req.json();
            return Response.json({ created: true, id: ctx.params.id, body }, { status: 201 });
          },
        },
      },
      {
        id: 'api-redirect-cookie',
        pattern: '/api/session',
        handlers: {
          POST: sessionPostHandler,
        },
      },
    ],
    matchApi: (pathname): MatchedApiRoute | null => {
      if (pathname === '/api/posts/42') {
        return {
          id: 'api-post-by-id',
          pattern: '/api/posts/:id',
          params: { id: '42' },
          handlers: {
            GET: async (_req, ctx) =>
              Response.json({
                id: ctx.params.id,
                sort: ctx.searchParams.get('sort'),
              }),
            POST: async (req, ctx) => {
              const body = await req.json();
              return Response.json({ created: true, id: ctx.params.id, body }, { status: 201 });
            },
          },
        };
      }
      if (pathname === '/api/session') {
        return {
          id: 'api-redirect-cookie',
          pattern: '/api/session',
          params: {},
          handlers: {
            POST: sessionPostHandler,
          },
        };
      }
      return null;
    },
  };
}

describe('handleApiRoute Web Standards API dispatcher', () => {
  it('returns null when no API route matches', async () => {
    const res = await handleApiRoute(new Request('https://example.com/unknown'), {
      manifest: createApiTestManifest(),
    });
    expect(res).toBeNull();
  });

  it('passes extracted params and searchParams to matched GET handler and returns 200 JSON', async () => {
    const res = await handleApiRoute(new Request('https://example.com/api/posts/42?sort=asc'), {
      manifest: createApiTestManifest(),
    });
    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toEqual({ id: '42', sort: 'asc' });
  });

  it('falls back HEAD requests to GET handler with empty body', async () => {
    const res = await handleApiRoute(
      new Request('https://example.com/api/posts/42?sort=desc', { method: 'HEAD' }),
      {
        manifest: createApiTestManifest(),
      },
    );
    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe('');
  });

  it('responds to OPTIONS with 204 and Allow header listing GET, HEAD, POST, OPTIONS', async () => {
    const res = await handleApiRoute(
      new Request('https://example.com/api/posts/42', { method: 'OPTIONS' }),
      {
        manifest: createApiTestManifest(),
      },
    );
    expect(res).not.toBeNull();
    expect(res?.status).toBe(204);
    expect(res?.headers.get('Allow')).toBe('GET, HEAD, POST, OPTIONS');
  });

  it('returns 405 Method Not Allowed with Allow header for unimplemented methods', async () => {
    const res = await handleApiRoute(
      new Request('https://example.com/api/posts/42', { method: 'DELETE' }),
      {
        manifest: createApiTestManifest(),
      },
    );
    expect(res).not.toBeNull();
    expect(res?.status).toBe(405);
    expect(res?.headers.get('Allow')).toBe('GET, HEAD, POST, OPTIONS');
  });

  it('merges RequestContext Set-Cookie safely onto immutable Response.redirect responses', async () => {
    const appendSpy = vi.spyOn(Headers.prototype, 'append');
    try {
      const res = await handleApiRoute(
        new Request('https://example.com/api/session', { method: 'POST' }),
        {
          manifest: createApiTestManifest(),
        },
      );
      expect(res).not.toBeNull();
      expect(res?.status).toBe(302);
      expect(res?.headers.get('Location')).toBe('https://example.com/done');
      const setCookies = res?.headers.getSetCookie() ?? [];
      if (setCookies.length > 0) {
        expect(setCookies.some((c) => c.includes('api_sid=v1'))).toBe(true);
      } else {
        const setCookieCalls = appendSpy.mock.calls.filter(
          ([name, value]) =>
            String(name).toLowerCase() === 'set-cookie' && String(value).includes('api_sid=v1'),
        );
        expect(setCookieCalls.length).toBeGreaterThanOrEqual(2);
      }
    } finally {
      appendSpy.mockRestore();
    }
  });

  it('flushes invalidate(tag) and invalidate(loader) calls into memoryCache after API route execution', async () => {
    const ArticlesTag = createTag(() => 'articles');
    const articlesLoader = serverLoader(async () => ({ items: [] }), {
      id: 'articlesLoader',
      scope: 'public',
    });
    const memoryCache = createServerMemoryCache();
    await memoryCache.set('tagged:{}', {
      jsonPayload: '{"ok":1}',
      etag: 'W/"1"',
      tags: ['articles'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await memoryCache.set('articlesLoader:{"page":1}', {
      jsonPayload: '{"page":1}',
      etag: 'W/"2"',
      tags: ['unrelated'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await memoryCache.set('__html:/articles', {
      jsonPayload: '<html></html>',
      etag: 'W/"3"',
      tags: ['__rk_loader:articlesLoader'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    const route = {
      id: 'api-revalidate',
      pattern: '/api/revalidate',
      handlers: {
        POST: createRevalidateHandler(ArticlesTag, articlesLoader),
      },
    };
    const manifest: RouteManifest = {
      routes: [],
      match: () => null,
      apiRoutes: [route],
      matchApi: (pathname): MatchedApiRoute | null =>
        pathname === '/api/revalidate' ? { ...route, params: {} } : null,
    };

    const res = await handleApiRoute(
      new Request('https://example.com/api/revalidate', { method: 'POST' }),
      { manifest, memoryCache },
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toEqual({ revalidated: true });
    expect(await memoryCache.get('tagged:{}')).toBeNull();
    expect(await memoryCache.get('articlesLoader:{"page":1}')).toBeNull();
    expect(await memoryCache.get('__html:/articles')).toBeNull();
  });

  it('defers getSessionUser in API routes unless resolveSessionUserAsync is invoked', async () => {
    const getSessionUserSpy = vi.fn(async () => ({ id: 'api-user-1' }));
    const healthRoute = {
      id: 'api-health',
      pattern: '/api/health',
      handlers: {
        GET: healthGetHandler,
      },
    };
    const profileRoute = {
      id: 'api-profile',
      pattern: '/api/profile',
      handlers: {
        GET: profileGetHandler,
      },
    };
    const manifest: RouteManifest = {
      routes: [],
      match: () => null,
      apiRoutes: [healthRoute, profileRoute],
      matchApi: (pathname): MatchedApiRoute | null => {
        if (pathname === '/api/health') {
          return { ...healthRoute, params: {} };
        }
        if (pathname === '/api/profile') {
          return { ...profileRoute, params: {} };
        }
        return null;
      },
    };

    const healthRes = await handleApiRoute(new Request('https://example.com/api/health'), {
      manifest,
      getSessionUser: getSessionUserSpy,
    });
    expect(healthRes?.status).toBe(200);
    expect(getSessionUserSpy).toHaveBeenCalledTimes(0);

    const profileRes = await handleApiRoute(new Request('https://example.com/api/profile'), {
      manifest,
      getSessionUser: getSessionUserSpy,
    });
    expect(profileRes?.status).toBe(200);
    await expect(profileRes?.json()).resolves.toEqual({ user: { id: 'api-user-1' } });
    expect(getSessionUserSpy).toHaveBeenCalledTimes(1);
  });
});
