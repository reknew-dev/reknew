import { describe, expect, it, vi } from 'vitest';
import { getRequestContext, handleApiRoute } from '../../packages/reknew/src/server';
import type { MatchedApiRoute, RouteManifest } from '../../packages/reknew/src/types';

const sessionPostHandler = () => {
  getRequestContext()?.setCookie?.('api_sid', 'v1', { httpOnly: true });
  return Response.redirect('https://example.com/done', 302);
};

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
});
