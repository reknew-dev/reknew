import { describe, expect, it, vi } from 'vitest';
import { handlePublicLoader } from '../../packages/reknew/src/server/handlers/public-loader';
import {
  createTag,
  notFound,
  redirect,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';
import {
  createServerMemoryCache,
  type ServerMemoryCache,
} from '../../packages/reknew/src/server/memory-cache';
import { createRevisionToken } from '../../packages/reknew/src/server/revision-token';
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

  it('bypasses memory cache and serves fresh data with private no-store when valid rev token matches tag', async () => {
    const memoryCache = createServerMemoryCache();
    const secrets: [string, ...string[]] = ['loader-test-secret-32-chars-long!'];

    let count = 0;
    const dynamicLoader = serverLoader(
      async ({ id }: { id: string }) => {
        count += 1;
        return { id, count };
      },
      {
        id: 'dynamicLoader',
        scope: 'public',
        schema: postSchema,
        cacheTag: ({ id }) => [postTag(id)],
      },
    );

    const initialReq = new Request(
      `https://example.com/_reknew/loader/dynamicLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}`,
    );
    const initialRes = await handlePublicLoader(initialReq, {
      loaders: { dynamicLoader },
      memoryCache,
      secrets,
    });
    expect(initialRes.status).toBe(200);
    const initialBody = await initialRes.json();
    expect(initialBody.data.count).toBe(1);

    const cachedReq = new Request(
      `https://example.com/_reknew/loader/dynamicLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}`,
    );
    const cachedRes = await handlePublicLoader(cachedReq, {
      loaders: { dynamicLoader },
      memoryCache,
      secrets,
    });
    const cachedBody = await cachedRes.json();
    expect(cachedBody.data.count).toBe(1);

    const rev = await createRevisionToken({
      expireAt: Date.now() + 15_000,
      invalidatedTags: ['post:p1'],
      secret: secrets[0],
    });

    const bypassReq = new Request(
      `https://example.com/_reknew/loader/dynamicLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}&rev=${encodeURIComponent(rev)}`,
    );
    const bypassRes = await handlePublicLoader(bypassReq, {
      loaders: { dynamicLoader },
      memoryCache,
      secrets,
    });
    expect(bypassRes.status).toBe(200);
    expect(bypassRes.headers.get('cache-control')).toBe('private, no-store');
    expect(bypassRes.headers.get('x-reknew-rev')).toBe('bypass');
    const bypassBody = await bypassRes.json();
    expect(bypassBody.data.count).toBe(2);
  });

  it('gracefully falls back to memory cache without 400 when rev token is expired or forged', async () => {
    const memoryCache = createServerMemoryCache();
    const secrets: [string, ...string[]] = ['loader-test-secret-32-chars-long!'];

    const staticLoader = serverLoader(async ({ id }: { id: string }) => ({ id, text: 'hello' }), {
      id: 'staticLoader',
      scope: 'public',
      schema: postSchema,
      cacheTag: ({ id }) => [postTag(id)],
    });

    const warmReq = new Request(
      `https://example.com/_reknew/loader/staticLoader?args=${encodeURIComponent(JSON.stringify({ id: 's1' }))}`,
    );
    await handlePublicLoader(warmReq, {
      loaders: { staticLoader },
      memoryCache,
      secrets,
    });

    const expiredRev = await createRevisionToken({
      expireAt: Date.now() - 5000,
      invalidatedTags: ['post:s1'],
      secret: secrets[0],
    });

    const expiredReq = new Request(
      `https://example.com/_reknew/loader/staticLoader?args=${encodeURIComponent(JSON.stringify({ id: 's1' }))}&rev=${encodeURIComponent(expiredRev)}`,
    );
    const expiredRes = await handlePublicLoader(expiredReq, {
      loaders: { staticLoader },
      memoryCache,
      secrets,
    });
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    expect(expiredRes.headers.get('x-reknew-rev')).toBeNull();

    const forgedReq = new Request(
      `https://example.com/_reknew/loader/staticLoader?args=${encodeURIComponent(JSON.stringify({ id: 's1' }))}&rev=tampered.token.invalid.sig`,
    );
    const forgedRes = await handlePublicLoader(forgedReq, {
      loaders: { staticLoader },
      memoryCache,
      secrets,
    });
    expect(forgedRes.status).toBe(200);
    expect(forgedRes.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=300');
    expect(forgedRes.headers.get('x-reknew-rev')).toBeNull();
  });

  it('blocks cross-site requests with 403 Forbidden when preventCrossSite is enabled', async () => {
    const crossSiteReq = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}`,
    );
    crossSiteReq.headers.set('sec-fetch-site', 'cross-site');

    const resForbidden = await handlePublicLoader(crossSiteReq, {
      ...options,
      preventCrossSite: true,
    });
    expect(resForbidden.status).toBe(403);
    const text = await resForbidden.text();
    expect(text).toContain('cross-site');

    const sameOriginReq = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}`,
    );
    sameOriginReq.headers.set('sec-fetch-site', 'same-origin');

    const resAllowed = await handlePublicLoader(sameOriginReq, {
      ...options,
      preventCrossSite: true,
    });
    expect(resAllowed.status).toBe(200);
  });

  it('blocks requests lacking X-Reknew-Request header with 403 Forbidden when requireReknewRequest is enabled', async () => {
    const missingHeaderReq = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}`,
    );
    const resForbiddenMissing = await handlePublicLoader(missingHeaderReq, {
      ...options,
      requireReknewRequest: true,
    });
    expect(resForbiddenMissing.status).toBe(403);

    const wrongHeaderReq = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}`,
      {
        headers: { 'X-Reknew-Request': '0' },
      },
    );
    const resForbiddenWrong = await handlePublicLoader(wrongHeaderReq, {
      ...options,
      requireReknewRequest: true,
    });
    expect(resForbiddenWrong.status).toBe(403);

    const validReq = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p1' }))}`,
      {
        headers: { 'X-Reknew-Request': '1' },
      },
    );
    const resAllowed = await handlePublicLoader(validReq, {
      ...options,
      requireReknewRequest: true,
    });
    expect(resAllowed.status).toBe(200);
  });

  it('emits Age header and remaining serverStaleTime on memoryCache 200 and 304 hits', async () => {
    const memoryCache = createServerMemoryCache();
    await memoryCache.set('articleLoader:{"id":"p_age"}', {
      jsonPayload: JSON.stringify({
        data: { id: 'p_age', title: 'Article p_age', count: 1 },
        etag: 'W/"etag_age"',
        tags: ['post:p_age'],
        serverStaleTime: 300_000,
      }),
      etag: 'W/"etag_age"',
      tags: ['post:p_age'],
      createdAt: Date.now() - 120_000,
      ttlMs: 300_000,
    });

    const hit200Req = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p_age' }))}`,
    );
    const hit200Res = await handlePublicLoader(hit200Req, {
      ...options,
      memoryCache,
    });

    expect(hit200Res.status).toBe(200);
    expect(Number(hit200Res.headers.get('age'))).toBeGreaterThanOrEqual(119);
    expect(Number(hit200Res.headers.get('age'))).toBeLessThanOrEqual(121);
    const hit200Json = await hit200Res.json();
    expect(hit200Json.serverStaleTime).toBeLessThanOrEqual(181_000);
    expect(hit200Json.serverStaleTime).toBeGreaterThanOrEqual(178_000);

    const hit304Req = new Request(
      `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p_age' }))}`,
      {
        headers: { 'If-None-Match': 'W/"etag_age"' },
      },
    );
    const hit304Res = await handlePublicLoader(hit304Req, {
      ...options,
      memoryCache,
    });

    expect(hit304Res.status).toBe(304);
    expect(Number(hit304Res.headers.get('age'))).toBeGreaterThanOrEqual(119);
  });

  it('skips memoryCache writes and enforces private no-store when public loader returns redirect()', async () => {
    const memoryCache = createServerMemoryCache();
    let execCount = 0;

    const redirectPublicLoader = serverLoader(
      async ({ id }: { id: string }) => {
        execCount += 1;
        return redirect(`/login?from=${id}`, 302);
      },
      {
        id: 'redirectPublicLoader',
        scope: 'public',
        schema: postSchema,
        serverStaleTime: 300_000,
      },
    );

    const req1 = new Request(
      `https://example.com/_reknew/loader/redirectPublicLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p_redir' }))}`,
    );
    const res1 = await handlePublicLoader(req1, {
      loaders: { redirectPublicLoader },
      memoryCache,
    });

    expect(res1.status).toBe(200);
    expect(res1.headers.get('cache-control')).toBe('private, no-store');
    expect(res1.headers.get('age')).toBeNull();
    const json1 = await res1.json();
    expect(json1.data).toEqual({
      $type: 'redirect',
      location: '/login?from=p_redir',
      status: 302,
    });
    expect(json1.serverStaleTime).toBe(0);
    expect(memoryCache.getEntryCount()).toBe(0);

    const req2 = new Request(
      `https://example.com/_reknew/loader/redirectPublicLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p_redir' }))}`,
    );
    const res2 = await handlePublicLoader(req2, {
      loaders: { redirectPublicLoader },
      memoryCache,
    });

    expect(res2.status).toBe(200);
    expect(execCount).toBe(2);
    expect(memoryCache.getEntryCount()).toBe(0);
  });

  it('skips memoryCache writes, uses private no-store, and avoids 304 for public loader notFound()', async () => {
    const memoryCache = createServerMemoryCache();

    const notFoundPublicLoader = serverLoader(async () => notFound(), {
      id: 'notFoundPublicLoader',
      scope: 'public',
      serverStaleTime: 300_000,
    });

    const req1 = new Request('https://example.com/_reknew/loader/notFoundPublicLoader?args={}');
    const res1 = await handlePublicLoader(req1, {
      loaders: { notFoundPublicLoader },
      memoryCache,
    });

    expect(res1.status).toBe(200);
    expect(res1.headers.get('cache-control')).toBe('private, no-store');
    const etag = res1.headers.get('etag') ?? '';
    expect(etag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    const json1 = await res1.json();
    expect(json1.data).toEqual({ $type: 'notFound' });
    expect(json1.serverStaleTime).toBe(0);
    expect(memoryCache.getEntryCount()).toBe(0);

    const req2 = new Request('https://example.com/_reknew/loader/notFoundPublicLoader?args={}', {
      headers: { 'If-None-Match': etag },
    });
    const res2 = await handlePublicLoader(req2, {
      loaders: { notFoundPublicLoader },
      memoryCache,
    });

    expect(res2.status).toBe(200);
    expect(res2.headers.get('cache-control')).toBe('private, no-store');
    expect(memoryCache.getEntryCount()).toBe(0);
  });

  it('bypasses memoryCache reads and writes when serverStaleTime <= 0', async () => {
    const memoryCache = createServerMemoryCache();
    let execCount = 0;

    const zeroTtlLoader = serverLoader(
      async () => {
        execCount += 1;
        return { count: execCount };
      },
      {
        id: 'zeroTtlLoader',
        scope: 'public',
        serverStaleTime: 0,
      },
    );

    const req1 = new Request('https://example.com/_reknew/loader/zeroTtlLoader?args={}');
    const res1 = await handlePublicLoader(req1, {
      loaders: { zeroTtlLoader },
      memoryCache,
    });

    expect(res1.status).toBe(200);
    expect(res1.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=0');
    expect(memoryCache.getEntryCount()).toBe(0);
    const json1 = await res1.json();
    expect(json1.data).toEqual({ count: 1 });
    expect(json1.serverStaleTime).toBe(0);

    const req2 = new Request('https://example.com/_reknew/loader/zeroTtlLoader?args={}');
    const res2 = await handlePublicLoader(req2, {
      loaders: { zeroTtlLoader },
      memoryCache,
    });

    expect(res2.status).toBe(200);
    expect(execCount).toBe(2);
    expect(memoryCache.getEntryCount()).toBe(0);
  });

  it('computes Age header and adjusted remaining serverStaleTime on fetchOrSet 200 and 304 responses', async () => {
    const baseCache = createServerMemoryCache();
    const agedCreatedAt = Date.now() - 90_000;
    const agedEntry = {
      jsonPayload: JSON.stringify({
        data: { id: 'p_fos', title: 'Single-Flight Hit' },
        etag: 'W/"aged_fos"',
        tags: ['post:p_fos'],
        serverStaleTime: 300_000,
      }),
      etag: 'W/"aged_fos"',
      tags: ['post:p_fos'],
      createdAt: agedCreatedAt,
      ttlMs: 300_000,
    };

    const fetchOrSetOnlyCache: ServerMemoryCache = {
      ...baseCache,
      async get() {
        return null;
      },
      async fetchOrSet() {
        return agedEntry;
      },
    };

    const res200 = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p_fos' }))}`,
      ),
      {
        loaders: { articleLoader },
        memoryCache: fetchOrSetOnlyCache,
      },
    );

    expect(res200.status).toBe(200);
    expect(Number(res200.headers.get('age'))).toBeGreaterThanOrEqual(89);
    expect(Number(res200.headers.get('age'))).toBeLessThanOrEqual(91);
    const json200 = await res200.json();
    expect(json200.serverStaleTime).toBeLessThanOrEqual(211_000);
    expect(json200.serverStaleTime).toBeGreaterThanOrEqual(208_000);

    const res304 = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(JSON.stringify({ id: 'p_fos' }))}`,
        {
          headers: { 'If-None-Match': 'W/"aged_fos"' },
        },
      ),
      {
        loaders: { articleLoader },
        memoryCache: fetchOrSetOnlyCache,
      },
    );

    expect(res304.status).toBe(304);
    expect(Number(res304.headers.get('age'))).toBeGreaterThanOrEqual(89);
    expect(Number(res304.headers.get('age'))).toBeLessThanOrEqual(91);
  });

  it('preserves etag and tags in JSON response when hitting an SSR-warmed serverMemoryCache entry', async () => {
    const { handleSsr } = await import('../../packages/reknew/src/server/handlers/ssr-handler');
    const sharedMemoryCache = createServerMemoryCache();

    let execCount = 0;
    const ssrWarmedLoader = serverLoader(
      async () => {
        execCount += 1;
        return { title: 'Warmed by SSR' };
      },
      {
        id: 'ssrWarmedLoader',
        scope: 'public',
        serverStaleTime: 120_000,
        cacheTag: () => [createTag((id: string) => `article:${id}`)('warmed-1')],
      },
    );

    const ssrRes = await handleSsr(new Request('https://example.com/warmed'), {
      serverMemoryCache: sharedMemoryCache,
      manifest: {
        routes: [],
        match: (pathname) =>
          pathname === '/warmed'
            ? {
                id: 'warmed',
                pattern: '^/warmed$',
                params: {},
                component: () => null,
                loaders: [ssrWarmedLoader],
              }
            : null,
      },
    });
    expect(ssrRes.status).toBe(200);
    expect(execCount).toBe(1);

    const rpcRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/ssrWarmedLoader?args={}'),
      {
        loaders: { ssrWarmedLoader },
        memoryCache: sharedMemoryCache,
      },
    );

    expect(rpcRes.status).toBe(200);
    expect(execCount).toBe(1);
    const json = await rpcRes.json();
    expect(json.data).toEqual({ title: 'Warmed by SSR' });
    expect(json.etag).toMatch(/^W\/"[0-9a-f]{16}"$/);
    expect(json.tags).toEqual(['article:warmed-1']);
  });

  it('does not bypass memoryCache with rev token when public loader has no cacheTag', async () => {
    const cache = createServerMemoryCache();
    let execCount = 0;

    const taglessLoader = serverLoader(
      async () => {
        execCount += 1;
        return { v: execCount };
      },
      {
        id: 'taglessPubLoader',
        scope: 'public',
        serverStaleTime: 60_000,
      },
    );

    const secret = 'tagless-rev-secret';
    const res1 = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/taglessPubLoader?args={}'),
      {
        loaders: { taglessPubLoader: taglessLoader },
        memoryCache: cache,
        secrets: [secret],
      },
    );
    expect(res1.status).toBe(200);
    expect(execCount).toBe(1);

    const revToken = await createRevisionToken({
      invalidatedTags: ['unrelated:tag'],
      secret,
    });

    const res2 = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/taglessPubLoader?args={}&rev=${encodeURIComponent(revToken)}`,
      ),
      {
        loaders: { taglessPubLoader: taglessLoader },
        memoryCache: cache,
        secrets: [secret],
      },
    );
    expect(res2.status).toBe(200);
    expect(res2.headers.get('x-reknew-rev')).toBeNull();
    expect(execCount).toBe(1);
    expect(await res2.json()).toMatchObject({ data: { v: 1 } });
  });

  it('enforces GET/HEAD, returns 400 on malformed URI, 404 on prototype keys, and clamps negative serverStaleTime', async () => {
    const negStaleLoader = serverLoader(async () => ({ ok: true }), {
      id: 'negStalePubLoader',
      scope: 'public',
      serverStaleTime: -5000,
    });

    const postRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/negStalePubLoader', { method: 'POST' }),
      { loaders: { negStalePubLoader: negStaleLoader } },
    );
    expect(postRes.status).toBe(405);

    const malformedRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/%E0%A4%A'),
      { loaders: { negStalePubLoader: negStaleLoader } },
    );
    expect(malformedRes.status).toBe(400);

    const protoRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/toString'),
      { loaders: { negStalePubLoader: negStaleLoader } },
    );
    expect(protoRes.status).toBe(404);

    const headRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/negStalePubLoader', { method: 'HEAD' }),
      { loaders: { negStalePubLoader: negStaleLoader } },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Cache-Control')).toBe('public, max-age=0, s-maxage=0');
    expect(await headRes.text()).toBe('');
  });

  it('treats thrown control envelopes as non-cacheable control responses', async () => {
    const cache = createServerMemoryCache();
    const thrownRedirectLoader = serverLoader(
      async () => {
        throw { $type: 'redirect', location: '/moved', status: 302 };
      },
      {
        id: 'thrownRedirectPubLoader',
        scope: 'public',
        serverStaleTime: 60_000,
      },
    );

    const res = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/thrownRedirectPubLoader?args={}'),
      { loaders: { thrownRedirectPubLoader: thrownRedirectLoader }, memoryCache: cache },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toMatchObject({
      data: { $type: 'redirect', location: '/moved', status: 302 },
      serverStaleTime: 0,
    });
    expect(await cache.get('thrownRedirectPubLoader:{}')).toBeNull();
  });

  it('emits Cache-Tag on cacheable 200/304 responses and omits it on rev bypass or control envelopes', async () => {
    const cache = createServerMemoryCache();
    const secrets: [string, ...string[]] = ['cache-tag-secret-key'];
    const taggedLoader = serverLoader(
      async ({ id }: { id: string }) => {
        if (id === 'missing') {
          return notFound();
        }
        return { id, title: `Post ${id}` };
      },
      {
        id: 'taggedPubLoader',
        scope: 'public',
        schema: postSchema,
        serverStaleTime: 60_000,
        cacheTag: ({ id }: { id: string }) => [postTag(id)],
      },
    );

    const res200 = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/taggedPubLoader?args={"id":"p1"}'),
      { loaders: { taggedPubLoader: taggedLoader }, memoryCache: cache, secrets },
    );
    expect(res200.status).toBe(200);
    expect(res200.headers.get('Cache-Tag')).toBe('post:p1');
    const etag = res200.headers.get('ETag');
    expect(etag).toBeTruthy();

    const res304 = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/taggedPubLoader?args={"id":"p1"}', {
        headers: { 'If-None-Match': etag as string },
      }),
      { loaders: { taggedPubLoader: taggedLoader }, memoryCache: cache, secrets },
    );
    expect(res304.status).toBe(304);
    expect(res304.headers.get('Cache-Tag')).toBe('post:p1');

    const revToken = await createRevisionToken({
      invalidatedTags: ['post:p1'],
      secret: secrets[0] as string,
    });
    const revRes = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/taggedPubLoader?args={"id":"p1"}&rev=${encodeURIComponent(revToken)}`,
      ),
      { loaders: { taggedPubLoader: taggedLoader }, memoryCache: cache, secrets },
    );
    expect(revRes.status).toBe(200);
    expect(revRes.headers.get('X-Reknew-Rev')).toBe('bypass');
    expect(revRes.headers.get('Cache-Tag')).toBeNull();

    const controlRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/taggedPubLoader?args={"id":"missing"}'),
      { loaders: { taggedPubLoader: taggedLoader }, memoryCache: cache, secrets },
    );
    expect(controlRes.status).toBe(200);
    expect(controlRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(controlRes.headers.get('Cache-Tag')).toBeNull();
  });

  it('invokes transforming schema.parse exactly once when TInput differs from TOutput', async () => {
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

    const transformPubLoader = serverLoader(
      async (args: { id: number }) => ({
        parsedId: args.id,
        isNumber: typeof args.id === 'number',
      }),
      {
        id: 'transformPubLoader',
        scope: 'public',
        schema: transformSchema,
        serverStaleTime: 60_000,
      },
    );

    const res = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/transformPubLoader?args=${encodeURIComponent(JSON.stringify({ id: '42' }))}`,
      ),
      { loaders: { transformPubLoader } },
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { parsedId: number; isNumber: boolean } };
    expect(json.data).toEqual({ parsedId: 42, isNumber: true });
    expect(parseCount).toBe(1);
  });

  it('refreshes local memoryCache when bypassing stale cache via valid rev token', async () => {
    const cache = createServerMemoryCache();
    const revSecrets: [string, ...string[]] = ['rev-refresh-secret-key-32-chars!!'];
    let count = 1;
    const revRefreshLoader = serverLoader(async () => ({ count }), {
      id: 'revRefreshLoader',
      scope: 'public',
      cacheTag: () => [postTag('p_rev')],
      serverStaleTime: 60_000,
    });

    const firstRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/revRefreshLoader?args=%7B%7D'),
      { loaders: { revRefreshLoader }, memoryCache: cache, secrets: revSecrets },
    );
    expect(firstRes.status).toBe(200);
    expect(((await firstRes.json()) as { data: { count: number } }).data).toEqual({ count: 1 });

    count = 2;
    const revToken = await createRevisionToken({
      invalidatedTags: ['post:p_rev'],
      secret: revSecrets[0],
    });
    const revRes = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/revRefreshLoader?args=%7B%7D&rev=${encodeURIComponent(revToken)}`,
      ),
      { loaders: { revRefreshLoader }, memoryCache: cache, secrets: revSecrets },
    );
    expect(revRes.status).toBe(200);
    expect(revRes.headers.get('X-Reknew-Rev')).toBe('bypass');
    expect(((await revRes.json()) as { data: { count: number } }).data).toEqual({ count: 2 });

    count = 3;
    const afterRes = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/revRefreshLoader?args=%7B%7D'),
      { loaders: { revRefreshLoader }, memoryCache: cache, secrets: revSecrets },
    );
    expect(afterRes.status).toBe(200);
    expect(((await afterRes.json()) as { data: { count: number } }).data).toEqual({ count: 2 });
  });

  it('handles omitted args query parameter via empty-object fallback and optional schema parsing', async () => {
    const optionalStringSchema: Schema<string | undefined> = {
      parse: (raw: unknown) => {
        if (raw !== undefined && typeof raw !== 'string') {
          throw new Error('Expected string or undefined');
        }
        return raw ?? 'default';
      },
    };
    const optionalStringLoader = serverLoader(
      async (input: string | undefined) => ({ value: input }),
      {
        id: 'optionalStringPublicLoader',
        scope: 'public',
        schema: optionalStringSchema,
      },
    );

    const objectOnlySchema: Schema<{ page: number }> = {
      parse: (raw: unknown) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Expected object');
        }
        const rec = raw as { page?: number };
        return { page: typeof rec.page === 'number' ? rec.page : 1 };
      },
    };
    const objectOnlyLoader = serverLoader(
      async (input: { page: number }) => ({ page: input.page }),
      {
        id: 'objectOnlyPublicLoader',
        scope: 'public',
        schema: objectOnlySchema,
      },
    );

    const resOptional = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/optionalStringPublicLoader'),
      { loaders: { optionalStringPublicLoader: optionalStringLoader } },
    );
    expect(resOptional.status).toBe(200);
    await expect(resOptional.json()).resolves.toMatchObject({ data: { value: 'default' } });

    const resObject = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/objectOnlyPublicLoader'),
      { loaders: { objectOnlyPublicLoader: objectOnlyLoader } },
    );
    expect(resObject.status).toBe(200);
    await expect(resObject.json()).resolves.toMatchObject({ data: { page: 1 } });
  });

  it('supports configurable maxArgsLength while keeping 1024 default threshold', async () => {
    const payload = JSON.stringify({ id: 'x'.repeat(1500) });

    const defaultRes = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(payload)}`,
      ),
      options,
    );
    expect(defaultRes.status).toBe(414);

    const customRes = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/articleLoader?args=${encodeURIComponent(payload)}`,
      ),
      {
        ...options,
        maxArgsLength: 4096,
      },
    );
    expect(customRes.status).toBe(200);
  });

  it('emits stale-while-revalidate in Cache-Control when serverSwrTime is configured on a public loader', async () => {
    const swrLoader = serverLoader(async () => ({ items: [1, 2, 3] }), {
      id: 'swrPublicLoader',
      scope: 'public',
      serverStaleTime: 300_000,
      serverSwrTime: 120_000,
    } as never);

    const res = await handlePublicLoader(
      new Request('https://example.com/_reknew/loader/swrPublicLoader'),
      { loaders: { swrPublicLoader: swrLoader } },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(
      'public, max-age=0, s-maxage=300, stale-while-revalidate=120',
    );
  });
});
