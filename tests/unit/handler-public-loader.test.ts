import { describe, expect, it, vi } from 'vitest';
import { handlePublicLoader } from '../../packages/reknew/src/server/handlers/public-loader';
import { createTag, serverLoader } from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { Schema } from '../../packages/reknew/src/types';

describe('Public Loader GET handler (GET /_reknew/loader/:loaderId)', () => {
  const postTag = createTag((id: string) => `post:${id}`);
  const postSchema: Schema<{ id: string }> = {
    parse: (raw: unknown) => {
      const data = raw as { id: string };
      if (!data || typeof data.id !== 'string') {
        throw new Error('Invalid post id');
      }
      return data;
    },
  };

  const articleLoader = serverLoader(
    async ({ id }: { id: string }) => {
      return { id, title: `Article ${id}`, views: 100 };
    },
    {
      id: 'articleLoader',
      scope: 'public',
      schema: postSchema,
      cacheTag: ({ id }) => [postTag(id)],
      serverStaleTime: 300000,
    },
  );

  const secretLoader = serverLoader(async () => ({ secret: '123' }), {
    id: 'secretLoader',
    scope: 'private',
    schema: { parse: (d) => d as Record<string, never> },
  });

  const options = {
    loaders: {
      articleLoader,
      secretLoader,
    },
    buildId: 'build_v1',
  };

  it('returns 414 URI Too Long when args query parameter exceeds 1024 characters', async () => {
    const longArg = 'a'.repeat(1025);
    const req = new Request(`https://example.com/_reknew/loader/articleLoader?args=${longArg}`);
    const res = await handlePublicLoader(req, options);

    expect(res.status).toBe(414);
  });

  it('returns 400 Bad Request when JSON parsing fails', async () => {
    const req = new Request('https://example.com/_reknew/loader/articleLoader?args={bad-json}');
    const res = await handlePublicLoader(req, options);

    expect(res.status).toBe(400);
  });

  it('returns 400 Bad Request when schema validation fails', async () => {
    const req = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 123 }))}`,
    );
    const res = await handlePublicLoader(req, options);

    expect(res.status).toBe(400);
  });

  it('returns 404 when loader does not exist', async () => {
    const req = new Request('https://example.com/_reknew/loader/unknownLoader?args={}');
    const res = await handlePublicLoader(req, options);

    expect(res.status).toBe(404);
  });

  it('returns 403 when loader is not public', async () => {
    const req = new Request('https://example.com/_reknew/loader/secretLoader?args={}');
    const res = await handlePublicLoader(req, options);

    expect(res.status).toBe(403);
  });

  it('returns 200 OK with ETag, Cache-Control and payload on cache miss', async () => {
    const req = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}&v=build_v1`,
    );
    const res = await handlePublicLoader(req, options);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    expect(res.headers.get('etag')).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(res.headers.get('x-reload-required')).toBeNull();

    const body = await res.json();
    expect(body.data).toEqual({ id: 'p1', title: 'Article p1', views: 100 });
    expect(body.tags).toEqual(['post:p1']);
    expect(body.serverStaleTime).toBe(300000);
    expect(body.etag).toBe(res.headers.get('etag'));
  });

  it('returns 304 Not Modified when If-None-Match matches ETag', async () => {
    const initialReq = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p2' }))}`,
    );
    const initialRes = await handlePublicLoader(initialReq, options);
    const etag = initialRes.headers.get('etag') ?? '';

    const conditionalReq = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p2' }))}`,
      {
        headers: {
          'if-none-match': etag,
        },
      },
    );
    const res = await handlePublicLoader(conditionalReq, options);

    expect(res.status).toBe(304);
    expect(res.headers.get('etag')).toBe(etag);
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
  });

  it('serves from ServerMemoryCache without re-executing loader', async () => {
    const compute = vi.fn(async ({ id }: { id: string }) => ({ id, calculated: true }));
    const cachedLoader = serverLoader(compute, {
      id: 'cachedLoader',
      scope: 'public',
      schema: postSchema,
      serverStaleTime: 60000,
    });

    const memoryCache = createServerMemoryCache();
    const customOptions = {
      loaders: { cachedLoader },
      memoryCache,
      buildId: 'build_v1',
    };

    const req1 = new Request(
      `https://example.com/_reknew/loader/cachedLoader?args=${encodeURIComponent(JSON.stringify({ id: 'm1' }))}`,
    );
    const res1 = await handlePublicLoader(req1, customOptions);
    expect(res1.status).toBe(200);
    expect(compute).toHaveBeenCalledTimes(1);

    const req2 = new Request(
      `https://example.com/_reknew/loader/cachedLoader?args=${encodeURIComponent(JSON.stringify({ id: 'm1' }))}`,
    );
    const res2 = await handlePublicLoader(req2, customOptions);
    expect(res2.status).toBe(200);
    expect(compute).toHaveBeenCalledTimes(1);

    const json2 = await res2.json();
    expect(json2.data).toEqual({ id: 'm1', calculated: true });
  });

  it('attaches X-Reload-Required: true header when buildId mismatches', async () => {
    const req = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p3' }))}&v=old_build`,
    );
    const res = await handlePublicLoader(req, options);

    expect(res.status).toBe(200);
    expect(res.headers.get('x-reload-required')).toBe('true');
  });

  it('defaults serverStaleTime to 300_000 (s-maxage=300) and normalizes payload before ETag calculation', async () => {
    const defaultTtlLoader = serverLoader(
      async ({ id }: { id: string }) => ({
        b: 2,
        a: 1,
        id,
        omitted: undefined,
      }),
      {
        id: 'defaultTtlLoader',
        scope: 'public',
        schema: postSchema,
      },
    );

    const req = new Request(
      `https://example.com/_reknew/loader/defaultTtlLoader?args=${encodeURIComponent(JSON.stringify({ id: 'd1' }))}`,
    );
    const res = await handlePublicLoader(req, {
      loaders: { defaultTtlLoader },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    const body = await res.json();
    expect(body.serverStaleTime).toBe(300_000);
    expect(body.data).toEqual({ a: 1, b: 2, id: 'd1' });
  });
});
