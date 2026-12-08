import { describe, expect, it, vi } from 'vitest';
import {
  createTag,
  getServerActionById,
  getServerLoaderById,
  invalidate,
  notFound,
  redirect,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';
import {
  createRequestContext,
  getRequestContext,
  PublicLoaderSecurityError,
  runWithRequestContext,
} from '../../packages/reknew/src/server/request-context';
import type { Schema } from '../../packages/reknew/src/types';

describe('serverLoader, serverAction, and server control helpers', () => {
  const numberSchema: Schema<{ num: number }> = {
    parse: (raw: unknown) => {
      const data = raw as { num: number };
      if (typeof data?.num !== 'number') {
        throw new Error('Expected number');
      }
      return data;
    },
  };

  it('creates serverLoader and validates schema', async () => {
    const handler = vi.fn(async ({ num }: { num: number }) => num * 2);
    const loader = serverLoader(handler, {
      id: 'doubleLoader',
      scope: 'public',
      schema: numberSchema,
    });

    expect(loader.id).toBe('doubleLoader');
    expect(loader.scope).toBe('public');

    const result = await loader({ num: 21 });
    expect(result).toBe(42);
    expect(handler).toHaveBeenCalledWith({ num: 21 });

    await expect(loader({ num: 'invalid' as unknown as number })).rejects.toThrow(
      'Expected number',
    );
  });

  it('memoizes loader execution within the same RequestContext', async () => {
    const compute = vi.fn(async ({ num }: { num: number }) => ({
      val: num * 10,
    }));
    const loader = serverLoader(compute, {
      id: 'memoLoader',
      scope: 'public',
      schema: numberSchema,
    });

    const ctx = createRequestContext({ requestId: 'req_loader' });

    await runWithRequestContext(ctx, async () => {
      const r1 = await loader({ num: 5 });
      const r2 = await loader({ num: 5 });

      expect(r1).toBe(r2);
      expect(compute).toHaveBeenCalledTimes(1);

      const r3 = await loader({ num: 6 });
      expect(r3.val).toBe(60);
      expect(compute).toHaveBeenCalledTimes(2);
    });
  });

  it('prevents public loader from accessing private resources or calling private loaders', async () => {
    const privateLoader = serverLoader(
      async () => {
        return { secret: 'super_secret' };
      },
      {
        id: 'secretLoader',
        scope: 'private',
        schema: { parse: (d) => d as Record<string, never> },
      },
    );

    const publicLoader = serverLoader(
      async () => {
        return await privateLoader({});
      },
      {
        id: 'leakyLoader',
        scope: 'public',
        schema: { parse: (d) => d as Record<string, never> },
      },
    );

    const ctx = createRequestContext({
      requestId: 'req_sec',
      currentScope: 'public',
    });

    await runWithRequestContext(ctx, async () => {
      await expect(publicLoader({})).rejects.toThrow(PublicLoaderSecurityError);
    });
  });

  it('throws PublicLoaderSecurityError when public loader attempts ctx.fetch with sensitive headers', async () => {
    const publicFetchLoader = serverLoader(
      async () => {
        const ctx = getRequestContext();
        if (ctx) {
          await ctx.fetch('https://api.example.com/data', {
            headers: { Authorization: 'Bearer token-123' },
          });
        }
        return { ok: true };
      },
      {
        id: 'publicFetchLoader',
        scope: 'public',
        schema: { parse: (d) => d as Record<string, never> },
      },
    );

    const privateFetchLoader = serverLoader(
      async () => {
        const ctx = getRequestContext();
        if (ctx) {
          const res = await ctx.fetch('https://api.example.com/user', {
            headers: { Authorization: 'Bearer valid-token' },
          });
          return await res.json();
        }
        return { ok: false };
      },
      {
        id: 'privateFetchLoader',
        scope: 'private',
        schema: { parse: (d) => d as Record<string, never> },
      },
    );

    const originalFetch = globalThis.fetch;
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ user: 'bob' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    globalThis.fetch = mockFetch;

    try {
      const publicCtx = createRequestContext({
        requestId: 'req_pub_fetch',
        currentScope: 'public',
      });

      await runWithRequestContext(publicCtx, async () => {
        await expect(publicFetchLoader({})).rejects.toThrow(PublicLoaderSecurityError);
      });

      const privateCtx = createRequestContext({
        requestId: 'req_priv_fetch',
        currentScope: 'private',
      });

      await runWithRequestContext(privateCtx, async () => {
        const result = await privateFetchLoader({});
        expect(result).toEqual({ user: 'bob' });
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('creates serverAction and tracks invalidated tags in RequestContext', async () => {
    const userTag = createTag((id: string) => `user:${id}`);
    const globalTag = createTag(() => 'users');

    const updateUserAction = serverAction(
      async ({ id }: { id: string }) => {
        invalidate(userTag(id));
        invalidate(globalTag());
        return { success: true };
      },
      {
        id: 'updateUser',
        schema: { parse: (d) => d as { id: string } },
      },
    );

    const ctx = createRequestContext({ requestId: 'req_act' });

    await runWithRequestContext(ctx, async () => {
      const result = await updateUserAction({ id: 'u42' });
      expect(result).toEqual({ success: true });
      expect(ctx.invalidatedTags.has('user:u42')).toBe(true);
      expect(ctx.invalidatedTags.has('users')).toBe(true);
    });
  });

  it('provides redirect and notFound control response envelopes', () => {
    const redir = redirect('/dashboard', 307);
    expect(redir).toEqual({
      $type: 'redirect',
      location: '/dashboard',
      status: 307,
    });

    const notFoundRes = notFound();
    expect(notFoundRes).toEqual({
      $type: 'notFound',
    });
  });

  it('registers created serverLoader and serverAction in global server registry', () => {
    const loader = serverLoader(async () => 'registered', {
      id: 'regLoader',
      scope: 'public',
    });
    const action = serverAction(async () => ({ done: true }), {
      id: 'regAction',
    });

    expect(getServerLoaderById('regLoader')).toBe(loader);
    expect(getServerActionById('regAction')).toBe(action);
  });

  it('records loader id and canonicalized args when invalidate is called with a ServerLoader', async () => {
    const ctx = createRequestContext({ currentScope: 'private' });
    const targetLoader = serverLoader(async (args: { id: string }) => args.id, {
      id: 'invalidateTargetLoader',
      scope: 'public',
    });

    await runWithRequestContext(ctx, async () => {
      invalidate(targetLoader, { id: '42' });
      expect(ctx.invalidatedKeys.has('invalidateTargetLoader:{"id":"42"}')).toBe(true);
      expect(ctx.invalidatedTags.has('invalidateTargetLoader:{"id":"42"}')).toBe(false);
    });
  });

  it('accepts optional input args on serverLoader and serverAction when schema applies defaults', async () => {
    const defaultedSchema = {
      parse: (raw: unknown): { page: number } => ({
        page: (raw as { page?: number } | undefined)?.page ?? 1,
      }),
      _input: undefined as unknown as { page?: number },
    };

    const pagedLoader = serverLoader(async (args) => ({ currentPage: args.page }), {
      id: 'defaultedPagedLoader',
      scope: 'public',
      schema: defaultedSchema,
    });

    const pagedAction = serverAction(async (args) => ({ savedPage: args.page }), {
      id: 'defaultedPagedAction',
      schema: defaultedSchema,
    });

    const loaderRes = await pagedLoader({});
    const actionRes = await pagedAction({});

    expect(loaderRes).toEqual({ currentPage: 1 });
    expect(actionRes).toEqual({ savedPage: 1 });
  });

  it('falls back to empty object when object-only schema loader or action is called without arguments', async () => {
    const objectOnlySchema = {
      parse: (raw: unknown): { page: number } => {
        if (!raw || typeof raw !== 'object') {
          throw new Error('expected object');
        }
        return { page: (raw as { page?: number }).page ?? 1 };
      },
      _input: undefined as unknown as { page?: number },
    };

    const objLoader = serverLoader(async (args) => ({ currentPage: args.page }), {
      id: 'objOnlyZeroArgLoader',
      scope: 'public',
      schema: objectOnlySchema,
    });

    const objAction = serverAction(async (args) => ({ savedPage: args.page }), {
      id: 'objOnlyZeroArgAction',
      schema: objectOnlySchema,
    });

    const loaderRes = await objLoader();
    const actionRes = await objAction();

    expect(loaderRes).toEqual({ currentPage: 1 });
    expect(actionRes).toEqual({ savedPage: 1 });
  });
});
