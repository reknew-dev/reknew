import { describe, expect, it } from 'vitest';
import { handlePrivateBatch } from '../../packages/reknew/src/server/handlers/private-batch';
import { createTag, serverLoader } from '../../packages/reknew/src/server/loader-action';
import { getRequestContext } from '../../packages/reknew/src/server/request-context';

describe('Private Batch POST handler (POST /_reknew/private-batch)', () => {
  const cartTag = createTag((id: string) => `cart:${id}`);

  const profileLoader = serverLoader(
    async () => {
      const ctx = getRequestContext();
      const user = ctx?.getSessionUser<{ id: string; name: string }>();
      return { id: user?.id ?? 'guest', name: user?.name ?? 'Guest User' };
    },
    {
      id: 'profileLoader',
      scope: 'private',
      schema: { parse: (d) => d as Record<string, never> },
    },
  );

  const cartLoader = serverLoader(
    async ({ userId }: { userId: string }) => {
      return { userId, items: ['item_1', 'item_2'] };
    },
    {
      id: 'cartLoader',
      scope: 'private',
      schema: { parse: (d) => d as { userId: string } },
      cacheTag: ({ userId }) => [cartTag(userId)],
    },
  );

  const options = {
    loaders: {
      profileLoader,
      cartLoader,
    },
    buildId: 'build_v1',
    userScope: 'hmac_user_1',
    contextInit: {
      sessionUser: { id: 'u1', name: 'Alice' },
    },
  };

  it('rejects request with 403 when X-Reknew-Request header is missing', async () => {
    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ loaders: [] }),
    });

    const res = await handlePrivateBatch(req, options);
    expect(res.status).toBe(403);
  });

  it('rejects request with 403 when Origin does not match Host', async () => {
    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ loaders: [] }),
    });
    req.headers.set('Origin', 'https://evil.com');
    req.headers.set('Host', 'example.com');

    const res = await handlePrivateBatch(req, options);
    expect(res.status).toBe(403);
  });

  it('rejects payload exceeding 64KB with 413 Payload Too Large', async () => {
    const hugePadding = 'x'.repeat(66000);
    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ loaders: [], padding: hugePadding }),
    });

    const res = await handlePrivateBatch(req, options);
    expect(res.status).toBe(413);
  });

  it('rejects batch exceeding 25 loaders with 400 Bad Request', async () => {
    const loaders = Array.from({ length: 26 }, (_, i) => ({
      loaderId: 'cartLoader',
      args: { userId: `u_${i}` },
    }));

    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ loaders }),
    });

    const res = await handlePrivateBatch(req, options);
    expect(res.status).toBe(400);
  });

  it('processes batch in parallel and returns userScope, notModified, and updated', async () => {
    const initialReq = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        loaders: [
          { loaderId: 'profileLoader', args: {} },
          { loaderId: 'cartLoader', args: { userId: 'u1' } },
        ],
      }),
    });

    const initialRes = await handlePrivateBatch(initialReq, options);
    expect(initialRes.status).toBe(200);
    expect(initialRes.headers.get('cache-control')).toBe('private, no-store');

    const initialJson = await initialRes.json();
    expect(initialJson.userScope).toBe('hmac_user_1');
    expect(initialJson.notModified).toEqual([]);
    expect(initialJson.updated['profileLoader:{}'].data).toEqual({
      id: 'u1',
      name: 'Alice',
    });
    expect(initialJson.updated['cartLoader:{"userId":"u1"}'].tags).toEqual(['cart:u1']);

    const profileEtag = initialJson.updated['profileLoader:{}'].etag;

    const secondReq = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        loaders: [
          { loaderId: 'profileLoader', args: {}, etag: profileEtag },
          { loaderId: 'cartLoader', args: { userId: 'u1' }, etag: 'W/"old_cart"' },
        ],
      }),
    });

    const secondRes = await handlePrivateBatch(secondReq, options);
    const secondJson = await secondRes.json();

    expect(secondJson.notModified).toContain('profileLoader:{}');
    expect(secondJson.updated['cartLoader:{"userId":"u1"}']).toBeDefined();
    expect(secondJson.updated['profileLoader:{}']).toBeUndefined();
  });

  it('attaches X-Reload-Required: true header when buildId mismatches', async () => {
    const req = new Request('https://example.com/_reknew/private-batch?v=old_build', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ loaders: [] }),
    });

    const res = await handlePrivateBatch(req, options);
    expect(res.headers.get('x-reload-required')).toBe('true');
  });

  it('isolates individual loader failures into errors[key] while returning 200 OK for healthy loaders', async () => {
    const failingLoader = serverLoader(
      async () => {
        throw new Error('Database timeout');
      },
      { id: 'failingLoader', scope: 'private' },
    );

    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        loaders: [
          { loaderId: 'profileLoader', args: {} },
          { loaderId: 'failingLoader', args: {} },
        ],
      }),
    });

    const res = await handlePrivateBatch(req, {
      ...options,
      loaders: {
        ...options.loaders,
        failingLoader,
      },
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.updated['profileLoader:{}']?.data).toEqual({
      id: 'u1',
      name: 'Alice',
    });
    expect(json.errors?.['failingLoader:{}']).toEqual({
      message: 'Database timeout',
    });
  });

  it('keys responses by raw request args for schema-defaulted loaders, isolates schema/public errors, and ignores null items', async () => {
    const { createBatchScheduler } = await import(
      '../../packages/reknew/src/runtime/cache/batch-scheduler'
    );

    const defaultedLoader = serverLoader(
      async (args: { limit: number }) => ({ limit: args.limit, items: ['a'] }),
      {
        id: 'defaultedPrivLoader',
        scope: 'private',
        schema: {
          parse: (raw: unknown) => {
            const obj = (raw ?? {}) as { limit?: number };
            if (obj.limit !== undefined && typeof obj.limit !== 'number') {
              throw new Error('limit must be a number');
            }
            return { limit: obj.limit ?? 10 };
          },
        },
      },
    );

    const publicOnlyLoader = serverLoader(async () => ({ ok: true }), {
      id: 'publicDisallowedLoader',
      scope: 'public',
    });

    const scheduler = createBatchScheduler(
      async (items) => {
        const res = await handlePrivateBatch(
          new Request('https://example.com/_reknew/private-batch', {
            method: 'POST',
            headers: {
              'X-Reknew-Request': '1',
              Origin: 'https://example.com',
              Host: 'example.com',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ loaders: items }),
          }),
          {
            loaders: {
              defaultedPrivLoader: defaultedLoader,
              publicDisallowedLoader: publicOnlyLoader,
            },
          },
        );
        return res.json();
      },
      { delayMs: 0 },
    );

    const pDefault = scheduler.schedule({ loaderId: 'defaultedPrivLoader', args: {} });
    const pInvalid = scheduler.schedule({
      loaderId: 'defaultedPrivLoader',
      args: { limit: 'bad' },
    });
    const pPublic = scheduler.schedule({ loaderId: 'publicDisallowedLoader', args: {} });

    const invalidExpect = expect(pInvalid).rejects.toThrow(/Schema validation failed/);
    const publicExpect = expect(pPublic).rejects.toThrow(/Public loaders cannot be requested/);

    await scheduler.flush();
    expect(await pDefault).toEqual({ limit: 10, items: ['a'] });
    await invalidExpect;
    await publicExpect;

    const nullItemRes = await handlePrivateBatch(
      new Request('https://example.com/_reknew/private-batch', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          Origin: 'https://example.com',
          Host: 'example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ loaders: [null, { loaderId: 'defaultedPrivLoader', args: {} }] }),
      }),
      {
        loaders: { defaultedPrivLoader: defaultedLoader },
      },
    );
    expect(nullItemRes.status).toBe(200);
    const nullItemJson = await nullItemRes.json();
    expect(nullItemJson.updated['defaultedPrivLoader:{}']?.data).toEqual({
      limit: 10,
      items: ['a'],
    });
  });

  it('places thrown control envelopes in updated instead of errors and guards non-string etag', async () => {
    const redirectPrivLoader = serverLoader(
      async () => {
        throw { $type: 'redirect', location: '/login', status: 302 };
      },
      { id: 'redirectThrownPrivLoader', scope: 'private' },
    );
    const okPrivLoader = serverLoader(async () => ({ ok: true }), {
      id: 'nonStringEtagPrivLoader',
      scope: 'private',
    });

    const res = await handlePrivateBatch(
      new Request('https://example.com/_reknew/private-batch', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          Origin: 'https://example.com',
          Host: 'example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          loaders: [
            { loaderId: 'redirectThrownPrivLoader', args: {} },
            { loaderId: 'nonStringEtagPrivLoader', args: {}, etag: 12345 as unknown as string },
          ],
        }),
      }),
      {
        loaders: {
          redirectThrownPrivLoader: redirectPrivLoader,
          nonStringEtagPrivLoader: okPrivLoader,
        },
      },
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.errors).toBeUndefined();
    expect(json.updated['redirectThrownPrivLoader:{}']?.data).toEqual({
      $type: 'redirect',
      location: '/login',
      status: 302,
    });
    expect(json.updated['nonStringEtagPrivLoader:{}']?.data).toEqual({ ok: true });
  });

  it('invokes transforming schema.parse exactly once per private batch item', async () => {
    let parseCount = 0;
    const transformSchema = {
      parse: (raw: unknown): { id: number } => {
        parseCount += 1;
        const obj = raw as { id?: unknown };
        if (typeof obj?.id !== 'string') {
          throw new Error('Expected string id');
        }
        return { id: Number(obj.id) };
      },
    };

    const transformPrivLoader = serverLoader(
      async (args: { id: number }) => ({
        parsedId: args.id,
        isNumber: typeof args.id === 'number',
      }),
      {
        id: 'transformPrivLoader',
        scope: 'private',
        schema: transformSchema,
      },
    );

    const res = await handlePrivateBatch(
      new Request('https://example.com/_reknew/private-batch', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          Origin: 'https://example.com',
          Host: 'example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          loaders: [{ loaderId: 'transformPrivLoader', args: { id: '42' } }],
        }),
      }),
      {
        loaders: { transformPrivLoader },
      },
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      errors?: Record<string, unknown>;
      updated: Record<string, { data: { parsedId: number; isNumber: boolean } }>;
    };
    expect(json.errors).toBeUndefined();
    expect(json.updated['transformPrivLoader:{"id":"42"}']?.data).toEqual({
      parsedId: 42,
      isNumber: true,
    });
    expect(parseCount).toBe(1);
  });

  it('cancels chunked ReadableStream immediately with 413 when incremental bytes exceed 64KB without Content-Length', async () => {
    let pulledChunks = 0;
    let cancelCount = 0;
    const encoder = new TextEncoder();

    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (pulledChunks > 10) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode('b'.repeat(20_000)));
      },
      cancel() {
        cancelCount += 1;
      },
    });

    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body,
      duplex: 'half',
    } as RequestInit);

    const res = await handlePrivateBatch(req, options);
    expect(res.status).toBe(413);
    expect(cancelCount).toBe(1);
    expect(pulledChunks).toBeLessThan(10);
  });

  it('masks internal error messages as Internal Server Error when NODE_ENV is production', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const secretErrLoader = serverLoader(
        async () => {
          throw new Error('SELECT * FROM secret_table failed');
        },
        { id: 'secretErrBatchLoader', scope: 'private' },
      );

      const req = new Request('https://example.com/_reknew/private-batch', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          Origin: 'https://example.com',
          Host: 'example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          loaders: [{ loaderId: secretErrLoader.id, args: {} }],
        }),
      });

      const res = await handlePrivateBatch(req, {
        loaders: { [secretErrLoader.id]: secretErrLoader },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { errors: Record<string, { message: string }> };
      const errMsg = body.errors['secretErrBatchLoader:{}']?.message;
      expect(errMsg).toBe('Internal Server Error');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('falls back to empty object in private-batch when object-only schema receives omitted args', async () => {
    const objSchemaLoader = serverLoader(async (args: { page: number }) => ({ page: args.page }), {
      id: 'objSchemaPrivLoader',
      scope: 'private',
      schema: {
        parse: (raw: unknown): { page: number } => {
          if (!raw || typeof raw !== 'object') {
            throw new Error('expected object');
          }
          return { page: (raw as { page?: number }).page ?? 1 };
        },
        _input: undefined as unknown as { page?: number },
      },
    });

    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        loaders: [{ loaderId: objSchemaLoader.id }],
      }),
    });

    const res = await handlePrivateBatch(req, {
      loaders: { [objSchemaLoader.id]: objSchemaLoader },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      updated: Record<string, { data: { page: number } }>;
      errors?: Record<string, { message: string }>;
    };
    expect(body.errors).toBeUndefined();
    expect(body.updated['objSchemaPrivLoader:{}']?.data).toEqual({ page: 1 });
  });
});
