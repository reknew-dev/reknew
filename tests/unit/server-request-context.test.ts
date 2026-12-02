import { describe, expect, it, vi } from 'vitest';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';
import {
  createRequestContext,
  getRequestContext,
  mergeContextResponseHeaders,
  PublicLoaderSecurityError,
  runWithRequestContext,
} from '../../packages/reknew/src/server/request-context';

describe('Server RequestContext and PublicLoaderSecurityError guard', () => {
  it('provides and isolates request context via AsyncLocalStorage', async () => {
    expect(getRequestContext()).toBeUndefined();

    const ctx = createRequestContext({ requestId: 'req_1' });
    const result = await runWithRequestContext(ctx, async () => {
      const current = getRequestContext();
      expect(current?.requestId).toBe('req_1');
      return 42;
    });

    expect(result).toBe(42);
    expect(getRequestContext()).toBeUndefined();
  });

  it('memoizes loader execution within the same request context', async () => {
    const ctx = createRequestContext({ requestId: 'req_2' });
    const computeFn = vi.fn(async (id: string) => ({ id, calculatedAt: Date.now() }));

    await runWithRequestContext(ctx, async () => {
      const p1 = ctx.memoizeLoader('userLoader', { id: 'u1' }, () => computeFn('u1'));
      const p2 = ctx.memoizeLoader('userLoader', { id: 'u1' }, () => computeFn('u1'));
      const p3 = ctx.memoizeLoader('userLoader', { id: 'u2' }, () => computeFn('u2'));

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

      expect(r1).toBe(r2);
      expect(r3.id).toBe('u2');
      expect(computeFn).toHaveBeenCalledTimes(2);
    });
  });

  it('memoizes GET fetch responses and returns distinct cloned bodies', async () => {
    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn(async (_url: string) => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const ctx = createRequestContext({ requestId: 'req_3' });

      await runWithRequestContext(ctx, async () => {
        const res1 = await ctx.fetch('https://api.example.com/data');
        const res2 = await ctx.fetch('https://api.example.com/data');

        expect(mockFetch).toHaveBeenCalledTimes(1);

        const json1 = await res1.json();
        const json2 = await res2.json();

        expect(json1).toEqual({ ok: true });
        expect(json2).toEqual({ ok: true });
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('throws PublicLoaderSecurityError when public scope attempts to access private data', async () => {
    const ctx = createRequestContext({
      requestId: 'req_4',
      currentScope: 'public',
      cookies: { session: 'secret_token' },
      headers: new Headers({ authorization: 'Bearer 123' }),
      sessionUser: { id: 'admin' },
    });

    await runWithRequestContext(ctx, async () => {
      expect(() => ctx.getCookies()).toThrow(PublicLoaderSecurityError);
      expect(() => ctx.getHeaders()).toThrow(PublicLoaderSecurityError);
      expect(() => ctx.getSessionUser()).toThrow(PublicLoaderSecurityError);
      expect(() => ctx.assertCanAccessPrivate('privateLoader')).toThrow(PublicLoaderSecurityError);
    });
  });

  it('allows access to cookies, headers, and session user in private scope', async () => {
    const ctx = createRequestContext({
      requestId: 'req_5',
      currentScope: 'private',
      cookies: { session: 'user_cookie' },
      headers: new Headers({ authorization: 'Bearer user' }),
      sessionUser: { id: 'user_1' },
    });

    await runWithRequestContext(ctx, async () => {
      expect(ctx.getCookies()).toEqual({ session: 'user_cookie' });
      expect(ctx.getHeaders().get('authorization')).toBe('Bearer user');
      expect(ctx.getSessionUser()).toEqual({ id: 'user_1' });
      expect(() => ctx.assertCanAccessPrivate('privateLoader')).not.toThrow();
    });
  });

  it('throws PublicLoaderSecurityError when ctx.fetch is called with sensitive headers in public scope', async () => {
    const ctx = createRequestContext({
      requestId: 'req_6',
      currentScope: 'public',
    });

    await runWithRequestContext(ctx, async () => {
      await expect(
        ctx.fetch('https://api.example.com/protected', {
          headers: { Authorization: 'Bearer my-secret-token' },
        }),
      ).rejects.toThrow(PublicLoaderSecurityError);

      await expect(
        ctx.fetch('https://api.example.com/protected', {
          headers: new Headers({ cookie: 'session_id=abc' }),
        }),
      ).rejects.toThrow(PublicLoaderSecurityError);

      await expect(
        ctx.fetch('https://api.example.com/protected', {
          headers: [['Proxy-Authorization', 'Basic xyz']],
        }),
      ).rejects.toThrow(PublicLoaderSecurityError);

      await expect(
        ctx.fetch(
          new Request('https://api.example.com/protected', {
            headers: { 'X-Api-Key': 'my-api-key' },
          }),
        ),
      ).rejects.toThrow(PublicLoaderSecurityError);
    });
  });

  it('allows sensitive headers in ctx.fetch when running in private scope', async () => {
    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ user: 'alice' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    globalThis.fetch = mockFetch;

    try {
      const ctx = createRequestContext({
        requestId: 'req_7',
        currentScope: 'private',
      });

      await runWithRequestContext(ctx, async () => {
        const res = await ctx.fetch('https://api.example.com/user', {
          headers: { Authorization: 'Bearer valid-user-token' },
        });
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data).toEqual({ user: 'alice' });
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('includes normalized request headers in ctx.fetch memoization key so Authorization/Accept headers do not collide', async () => {
    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization') ?? 'none';
      return new Response(JSON.stringify({ auth }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const ctx = createRequestContext({
        requestId: 'req_header_key',
        currentScope: 'private',
      });

      await runWithRequestContext(ctx, async () => {
        const resA1 = await ctx.fetch('https://api.example.com/profile', {
          headers: { Authorization: 'Bearer token-a', Accept: 'application/json' },
        });
        const resB = await ctx.fetch('https://api.example.com/profile', {
          headers: { Authorization: 'Bearer token-b', Accept: 'application/json' },
        });
        const resA2 = await ctx.fetch('https://api.example.com/profile', {
          headers: { accept: 'application/json', authorization: 'Bearer token-a' },
        });

        expect(await resA1.json()).toEqual({ auth: 'Bearer token-a' });
        expect(await resB.json()).toEqual({ auth: 'Bearer token-b' });
        expect(await resA2.json()).toEqual({ auth: 'Bearer token-a' });
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('uses getActiveScope() when recording executed loaders in memoizeLoader', async () => {
    const ctx = createRequestContext({
      requestId: 'req_nested_scope',
      currentScope: 'private',
    });

    await runWithRequestContext({ ...ctx, currentScope: 'public' }, async () => {
      await ctx.memoizeLoader('pubLoader', { id: 1 }, async () => ({ ok: true }));
    });

    const executed = ctx.getExecutedLoaders?.() ?? [];
    expect(executed).toHaveLength(1);
    expect(executed[0]?.scope).toBe('public');
  });

  it('records loader own scope when executing serverLoader(public) inside a private request context', async () => {
    const publicLoader = serverLoader(async (args: { id: string }) => ({ id: args.id }), {
      id: 'pubFromPrivateCtx',
      scope: 'public',
    });

    const ctx = createRequestContext({
      requestId: 'req_loader_scope',
      currentScope: 'private',
    });

    await runWithRequestContext(ctx, async () => {
      await publicLoader({ id: '42' });
    });

    const executed = ctx.getExecutedLoaders?.() ?? [];
    expect(executed).toHaveLength(1);
    expect(executed[0]?.loaderId).toBe('pubFromPrivateCtx');
    expect(executed[0]?.scope).toBe('public');
  });

  it('evicts failed fetch promises from fetchCache so subsequent retries succeed', async () => {
    const originalFetch = globalThis.fetch;
    let attempt = 0;
    const mockFetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('transient network error');
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const ctx = createRequestContext({
        requestId: 'req_fetch_retry',
        currentScope: 'private',
      });

      await runWithRequestContext(ctx, async () => {
        await expect(ctx.fetch('https://api.example.com/flaky')).rejects.toThrow(
          'transient network error',
        );
        const retryRes = await ctx.fetch('https://api.example.com/flaky');
        expect(retryRes.status).toBe(200);
        expect(await retryRes.json()).toEqual({ ok: true });
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('clones null-body status responses (204 No Content) across repeated memoized fetches without TypeError', async () => {
    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn(async () => new Response(null, { status: 204 }));
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const ctx = createRequestContext({
        requestId: 'req_fetch_204',
        currentScope: 'private',
      });

      await runWithRequestContext(ctx, async () => {
        const res1 = await ctx.fetch('https://api.example.com/empty');
        const res2 = await ctx.fetch('https://api.example.com/empty');
        expect(res1.status).toBe(204);
        expect(res2.status).toBe(204);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('replaces Request headers when fetchInit.headers is provided instead of merging them', async () => {
    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      return new Response(
        JSON.stringify({ old: headers.get('x-old'), next: headers.get('x-new') }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const ctx = createRequestContext({
        requestId: 'req_fetch_replace_headers',
        currentScope: 'private',
      });

      await runWithRequestContext(ctx, async () => {
        const reqA = new Request('https://api.example.com/items', {
          headers: { 'X-Old': 'one' },
        });
        const reqB = new Request('https://api.example.com/items', {
          headers: { 'X-Old': 'two' },
        });
        const res1 = await ctx.fetch(reqA, { headers: { 'X-New': '2' } });
        const res2 = await ctx.fetch(reqB, { headers: { 'X-New': '2' } });
        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('evicts rejected promises from memoizeLoader so subsequent calls retry', async () => {
    const ctx = createRequestContext({ currentScope: 'private' });
    let attempt = 0;

    const first = ctx.memoizeLoader('flakyLoader', { id: 1 }, async () => {
      attempt += 1;
      throw new Error('transient failure');
    });
    await expect(first).rejects.toThrow('transient failure');

    const second = ctx.memoizeLoader('flakyLoader', { id: 1 }, async () => {
      attempt += 1;
      return { ok: true };
    });
    await expect(second).resolves.toEqual({ ok: true });
    expect(attempt).toBe(2);
  });

  it('blocks setCookie and setResponseHeader in public scope with PublicLoaderSecurityError', () => {
    const publicCtx = createRequestContext({ currentScope: 'public' });
    expect(() => publicCtx.setCookie?.('sid', 'abc')).toThrow(PublicLoaderSecurityError);
    expect(() => publicCtx.setResponseHeader?.('X-Test', '1')).toThrow(PublicLoaderSecurityError);
    expect(() => publicCtx.appendResponseHeader?.('X-Test', '2')).toThrow(
      PublicLoaderSecurityError,
    );
    expect(() => publicCtx.deleteCookie?.('sid')).toThrow(PublicLoaderSecurityError);
  });

  it('serializes multiple Set-Cookie headers via setCookie and deleteCookie in private scope', () => {
    const privateCtx = createRequestContext({ currentScope: 'private' });
    privateCtx.setCookie?.('sid', 'tok123', {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      maxAge: 3600,
    });
    privateCtx.setCookie?.('prefs', 'a=1&b=2', { path: '/app' });
    privateCtx.deleteCookie?.('old_sid', { path: '/' });

    const cookies = privateCtx.getResponseHeaders?.().getSetCookie() ?? [];
    expect(cookies).toHaveLength(3);
    expect(cookies[0]).toContain('sid=tok123');
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('Secure');
    expect(cookies[0]).toContain('SameSite=Lax');
    expect(cookies[0]).toContain('Max-Age=3600');
    expect(cookies[1]).toContain('prefs=a%3D1%26b%3D2');
    expect(cookies[1]).toContain('Path=/app');
    expect(cookies[2]).toContain('old_sid=');
    expect(cookies[2]).toContain('Max-Age=0');
  });

  it('protects security response headers in mergeContextResponseHeaders and throws on post-flush setCookie', () => {
    const ctx = createRequestContext({ currentScope: 'private' });
    ctx.setResponseHeader?.('Cache-Control', 'public, max-age=9999');
    ctx.setResponseHeader?.('Content-Security-Policy', "default-src 'unsafe-inline'");
    ctx.setResponseHeader?.('ETag', 'W/"forged"');
    ctx.setResponseHeader?.('X-Custom-Header', 'allowed');

    const target = new Headers({
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'self'",
      ETag: 'W/"real"',
    });
    mergeContextResponseHeaders(target, ctx);

    expect(target.get('Cache-Control')).toBe('private, no-store');
    expect(target.get('Content-Security-Policy')).toBe("default-src 'self'");
    expect(target.get('ETag')).toBe('W/"real"');
    expect(target.get('X-Custom-Header')).toBe('allowed');

    ctx.markHeadersSent?.();
    expect(() => ctx.setCookie?.('late', 'val')).toThrow(
      'Cannot modify response headers or cookies after SSR streaming headers have already been flushed',
    );
  });

  it('validates Set-Cookie path, domain, maxAge, and expires attributes and preserves existing headers on appendResponseHeader merge', () => {
    const ctx = createRequestContext({ currentScope: 'private' });

    expect(() => ctx.setCookie?.('sid', '1', { maxAge: Number.NaN })).toThrow(
      'Invalid cookie maxAge',
    );
    expect(() => ctx.setCookie?.('sid', '1', { path: '/; Secure' })).toThrow('Invalid cookie path');
    expect(() => ctx.setCookie?.('sid', '1', { domain: 'a.com\r\nX-Evil: 1' })).toThrow(
      'Invalid cookie domain',
    );
    expect(() => ctx.setCookie?.('sid', '1', { expires: new Date('invalid') })).toThrow(
      'Invalid cookie expires date',
    );

    ctx.appendResponseHeader?.('Vary', 'Accept-Language');
    const target = new Headers({ Vary: 'Accept-Encoding' });
    mergeContextResponseHeaders(target, ctx);

    const varyHeader = target.get('Vary') ?? '';
    expect(varyHeader).toContain('Accept-Encoding');
    expect(varyHeader).toContain('Accept-Language');
  });

  it('allows setSessionUser, set, and get in private scope and blocks them with PublicLoaderSecurityError in public scope', () => {
    const privateCtx = createRequestContext({ currentScope: 'private' });
    expect(privateCtx.getSessionUser()).toBeUndefined();
    privateCtx.setSessionUser?.({ id: 'u9' });
    expect(privateCtx.getSessionUser()).toEqual({ id: 'u9' });

    expect(privateCtx.get?.('tenant')).toBeUndefined();
    privateCtx.set?.('tenant', 'acme');
    expect(privateCtx.get?.<string>('tenant')).toBe('acme');

    const publicCtx = createRequestContext({ currentScope: 'public' });
    expect(() => publicCtx.setSessionUser?.({ id: 'u1' })).toThrow(PublicLoaderSecurityError);
    expect(() => publicCtx.set?.('tenant', 'acme')).toThrow(PublicLoaderSecurityError);
    expect(() => publicCtx.get?.('tenant')).toThrow(PublicLoaderSecurityError);
  });
});
