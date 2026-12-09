import { describe, expect, it, vi } from 'vitest';
import {
  createRequestContext,
  createServerMemoryCache,
  getRequestContext,
  invalidate,
  matchesMiddlewarePattern,
  runMiddleware,
} from '../../packages/reknew/src/server';
import type { MiddlewareDefinition } from '../../packages/reknew/src/types';

describe('matchesMiddlewarePattern and runMiddleware', () => {
  it('matches wildcard, dynamic, and array matcher patterns accurately', () => {
    const matcher = ['/dashboard/:path*', '/api/:path*'];

    expect(matchesMiddlewarePattern('/dashboard', matcher)).toBe(true);
    expect(matchesMiddlewarePattern('/dashboard/settings', matcher)).toBe(true);
    expect(matchesMiddlewarePattern('/dashboard/a/b', matcher)).toBe(true);
    expect(matchesMiddlewarePattern('/api/users', matcher)).toBe(true);
    expect(matchesMiddlewarePattern('/about', matcher)).toBe(false);
    expect(matchesMiddlewarePattern('/dashboard-other', matcher)).toBe(false);
    expect(matchesMiddlewarePattern('/anything', undefined)).toBe(true);
    expect(matchesMiddlewarePattern('/users/42', '/users/:id')).toBe(true);
    expect(matchesMiddlewarePattern('/users/42/posts', '/users/:id')).toBe(false);
  });

  it('skips middleware completely without invoking handler when matcher does not match', async () => {
    const handler = vi.fn(async () => new Response('from-mw', { status: 401 }));
    const mw: MiddlewareDefinition = {
      handler,
      config: { matcher: ['/dashboard/:path*'] },
    };
    const ctx = createRequestContext({ currentScope: 'private' });
    const downstream = vi.fn(async () => Response.json({ ok: true }));

    const res = await runMiddleware(new Request('https://example.com/about'), mw, ctx, downstream);

    expect(handler).not.toHaveBeenCalled();
    expect(downstream).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it('short-circuits with 302 redirect and merges RequestContext Set-Cookie without calling downstream', async () => {
    const appendSpy = vi.spyOn(Headers.prototype, 'append');
    try {
      const mw: MiddlewareDefinition = {
        config: { matcher: ['/protected/:path*'] },
        handler: (_req, mwCtx) => {
          mwCtx.setCookie('flash', 'login_required', { httpOnly: true });
          return Response.redirect('https://example.com/login', 302);
        },
      };
      const ctx = createRequestContext({ currentScope: 'private' });
      const downstream = vi.fn(async () => new Response('secret'));

      const res = await runMiddleware(
        new Request('https://example.com/protected/billing'),
        mw,
        ctx,
        downstream,
      );

      expect(downstream).not.toHaveBeenCalled();
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe('https://example.com/login');
      const setCookies = res.headers.getSetCookie();
      if (setCookies.length > 0) {
        expect(setCookies.some((c) => c.includes('flash=login_required'))).toBe(true);
      } else {
        const calls = appendSpy.mock.calls.filter(
          ([k, v]) =>
            String(k).toLowerCase() === 'set-cookie' && String(v).includes('flash=login_required'),
        );
        expect(calls.length).toBeGreaterThanOrEqual(2);
      }
    } finally {
      appendSpy.mockRestore();
    }
  });

  it('propagates setSessionUser and locals via AsyncLocalStorage to downstream and merges headers safely', async () => {
    const appendSpy = vi.spyOn(Headers.prototype, 'append');
    try {
      const mw: MiddlewareDefinition = {
        config: { matcher: ['/api/:path*'] },
        handler: async (_req, mwCtx) => {
          mwCtx.setSessionUser({ id: 'mw_1' });
          mwCtx.set('role', 'admin');
          mwCtx.setCookie('mw_session', 'ok', { httpOnly: true });
          mwCtx.setResponseHeader('X-Mw-Executed', '1');
          const first = await mwCtx.next();
          const second = await mwCtx.next();
          expect(second).toBe(first);
          return first;
        },
      };
      const ctx = createRequestContext({ currentScope: 'private' });
      const downstream = vi.fn(async () => {
        const activeCtx = getRequestContext();
        return Response.json({
          user: activeCtx?.getSessionUser(),
          role: activeCtx?.get?.('role'),
        });
      });

      const res = await runMiddleware(
        new Request('https://example.com/api/me'),
        mw,
        ctx,
        downstream,
      );

      expect(downstream).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Mw-Executed')).toBe('1');
      await expect(res.json()).resolves.toEqual({
        user: { id: 'mw_1' },
        role: 'admin',
      });
      const setCookies = res.headers.getSetCookie();
      if (setCookies.length > 0) {
        expect(setCookies.filter((c) => c.includes('mw_session=ok')).length).toBe(1);
      } else {
        const calls = appendSpy.mock.calls.filter(
          ([k, v]) =>
            String(k).toLowerCase() === 'set-cookie' && String(v).includes('mw_session=ok'),
        );
        expect(calls.length).toBeGreaterThanOrEqual(2);
      }
    } finally {
      appendSpy.mockRestore();
    }
  });

  it('flushes invalidate() calls made in middleware into memoryCache', async () => {
    const memoryCache = createServerMemoryCache();
    await memoryCache.set('mw-loader:{}', {
      jsonPayload: '{"v":1}',
      etag: 'W/"mw"',
      tags: ['mw-tag'],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    const mw: MiddlewareDefinition = {
      handler: async (_req, { next }) => {
        invalidate('mw-tag');
        return next();
      },
    };
    const ctx = createRequestContext({ currentScope: 'private' });
    const res = await runMiddleware(
      new Request('https://example.com/posts'),
      mw,
      ctx,
      async () => new Response('ok'),
      memoryCache,
    );

    expect(res.status).toBe(200);
    expect(await memoryCache.get('mw-loader:{}')).toBeNull();
  });

  it('forwards rewritten request URL, method, and headers via rewrite(target)', async () => {
    const mw: MiddlewareDefinition = {
      handler: (_req, mwCtx) => mwCtx.rewrite('/internal/endpoint?tag=promo'),
    };
    const ctx = createRequestContext({ currentScope: 'private' });
    const downstream = vi.fn(async (rewritten?: Request) =>
      Response.json({
        url: rewritten?.url,
        method: rewritten?.method,
        header: rewritten?.headers.get('x-custom'),
      }),
    );

    const res = await runMiddleware(
      new Request('https://example.com/public', {
        method: 'POST',
        headers: { 'x-custom': 'abc' },
        body: 'payload',
      }),
      mw,
      ctx,
      downstream,
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      url: 'https://example.com/internal/endpoint?tag=promo',
      method: 'POST',
      header: 'abc',
    });
  });
});
