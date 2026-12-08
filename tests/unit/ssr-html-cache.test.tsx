import type React from 'react';
import { Suspense } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createHead } from '../../packages/reknew/src/index';
import { handleAction } from '../../packages/reknew/src/server/handlers/action-handler';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import {
  createTag,
  invalidate,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { RouteManifest } from '../../packages/reknew/src/types';

const ArticleTag = createTag((id: string) => `article:${id}`);

const secretUserUnhoistedLoader = serverLoader(async () => ({ email: 'secret@example.com' }), {
  id: 'privUserUnhoistedTest',
  scope: 'private',
});

function PageWithUnhoistedPrivateLoader() {
  const secret = secretUserUnhoistedLoader.read({});
  return <div>User: {secret.email}</div>;
}

function LiteralNoncePage() {
  return <div>Docs mention __REKNEW_NONCE__ literal</div>;
}

function PublicArticlePage({ id }: { id: string }) {
  return (
    <div>
      <h1 id="title">Article Title {id}</h1>
      <p id="body">Article Content</p>
    </div>
  );
}

function PrivateAccountPage() {
  return (
    <div>
      <h1 id="account">Secret Account</h1>
    </div>
  );
}

function StaticAboutPage() {
  return (
    <div>
      <h1>About Reknew</h1>
    </div>
  );
}

describe('Full-Page HTML ISR caching and on-demand invalidation', () => {
  it('caches pure public route HTML on initial SSR and serves cached HTML with dynamic CSP nonce on repeat request', async () => {
    let loaderCallCount = 0;
    const memoryCache = createServerMemoryCache();

    const articleLoader = serverLoader(
      async ({ id }: { id: string }) => {
        loaderCallCount++;
        return {
          id,
          title: `Article ${id}`,
          content: 'Hello World',
        };
      },
      {
        id: 'articleLoader',
        scope: 'public',
        schema: { parse: (d: { id: string }) => d },
        cacheTag: ({ id }) => [ArticleTag(id)],
        serverStaleTime: 120_000,
      },
    );

    const headDef = createHead(
      articleLoader,
      ({ params }) => ({ id: params.id ?? '1' }),
      ({ data }) => ({
        title: `${data.title} | Blog`,
      }),
    );

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'articleRoute',
          pattern: '/posts/:id',
          component: PublicArticlePage as React.ComponentType<Record<string, unknown>>,
          head: headDef,
          loaders: [articleLoader],
        },
      ],
      match(pathname: string) {
        if (pathname.startsWith('/posts/')) {
          const id = pathname.replace('/posts/', '');
          const route = this.routes[0];
          if (route) {
            return {
              ...route,
              params: { id },
            };
          }
        }
        return null;
      },
    };

    const req1 = new Request('https://example.com/posts/42');
    const res1 = await handleSsr(req1, {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res1.status).toBe(200);
    expect(loaderCallCount).toBe(1);

    const csp1 = res1.headers.get('Content-Security-Policy');
    const nonce1Match = csp1?.match(/'nonce-([A-Za-z0-9+/=]+)'/);
    expect(nonce1Match).toBeTruthy();
    const nonce1 = nonce1Match ? nonce1Match[1] : '';

    const cacheControl1 = res1.headers.get('Cache-Control');
    expect(cacheControl1).toBe('public, max-age=0, s-maxage=120, stale-while-revalidate=60');
    expect(res1.headers.get('Cache-Tag')).toBe('article:42');

    const etag1 = res1.headers.get('ETag');
    expect(etag1).toBeTruthy();
    expect(etag1).toMatch(/^W\/"[a-f0-9]{16}"$/);

    const html1 = await res1.text();
    expect(html1).toContain('<title>Article 42 | Blog</title>');
    expect(html1).toContain(`nonce="${nonce1}"`);
    expect(html1).not.toContain('__REKNEW_NONCE__');

    const cachedEntry = await memoryCache.get('shell:/posts/42');
    expect(cachedEntry).not.toBeNull();
    expect(cachedEntry?.jsonPayload).toContain('__REKNEW_NONCE__');
    expect(cachedEntry?.etag).toBe(etag1);
    expect(cachedEntry?.tags).toContain('article:42');

    const req2 = new Request('https://example.com/posts/42');
    const res2 = await handleSsr(req2, {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res2.status).toBe(200);
    expect(loaderCallCount).toBe(1);

    const csp2 = res2.headers.get('Content-Security-Policy');
    const nonce2Match = csp2?.match(/'nonce-([A-Za-z0-9+/=]+)'/);
    expect(nonce2Match).toBeTruthy();
    const nonce2 = nonce2Match ? nonce2Match[1] : '';
    expect(nonce2).not.toBe(nonce1);

    expect(res2.headers.get('Cache-Control')).toBe(
      'public, max-age=0, s-maxage=120, stale-while-revalidate=60',
    );
    expect(res2.headers.get('Cache-Tag')).toBe('article:42');
    expect(res2.headers.get('ETag')).toBe(etag1);

    const html2 = await res2.text();
    expect(html2).toContain('<title>Article 42 | Blog</title>');
    expect(html2).toContain(`nonce="${nonce2}"`);
    expect(html2).not.toContain(`nonce="${nonce1}"`);
    expect(html2).not.toContain('__REKNEW_NONCE__');
  });

  it('returns 304 Not Modified when If-None-Match matches cached HTML ETag', async () => {
    const memoryCache = createServerMemoryCache();

    const loader = serverLoader(async () => ({ message: 'ok' }), {
      id: 'simpleLoader',
      scope: 'public',
      schema: { parse: (d) => d },
      serverStaleTime: 60_000,
    });

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'simpleRoute',
          pattern: '/simple',
          component: StaticAboutPage as React.ComponentType<Record<string, unknown>>,
          loaders: [loader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/simple') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const initialRes = await handleSsr(new Request('https://example.com/simple'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(initialRes.status).toBe(200);
    const etag = initialRes.headers.get('ETag');
    expect(etag).toBeTruthy();

    const notModifiedRes = await handleSsr(
      new Request('https://example.com/simple', {
        headers: { 'If-None-Match': etag ?? '' },
      }),
      {
        manifest,
        serverMemoryCache: memoryCache,
      },
    );

    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.headers.get('ETag')).toBe(etag);
    expect(notModifiedRes.headers.get('Cache-Control')).toBe(
      'public, max-age=0, s-maxage=60, stale-while-revalidate=60',
    );
    const body = await notModifiedRes.text();
    expect(body).toBe('');
  });

  it('invalidates full-page HTML cache when tag is invalidated', async () => {
    let callCount = 0;
    const memoryCache = createServerMemoryCache();

    const articleLoader = serverLoader(
      async ({ id }: { id: string }) => {
        callCount++;
        return {
          id,
          title: `Version ${callCount}`,
        };
      },
      {
        id: 'versionedLoader',
        scope: 'public',
        schema: { parse: (d: { id: string }) => d },
        cacheTag: ({ id }) => [ArticleTag(id)],
      },
    );

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'postRoute',
          pattern: '/posts/:id',
          component: PublicArticlePage as React.ComponentType<Record<string, unknown>>,
          loaders: [articleLoader],
        },
      ],
      match(pathname: string) {
        if (pathname.startsWith('/posts/')) {
          const id = pathname.replace('/posts/', '');
          const route = this.routes[0];
          if (route) {
            return { ...route, params: { id } };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/posts/99'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    const html1 = await res1.text();
    expect(callCount).toBe(1);
    expect(html1).toContain('Version 1');

    await memoryCache.invalidateTags([ArticleTag('99')]);

    const res2 = await handleSsr(new Request('https://example.com/posts/99'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    const html2 = await res2.text();
    expect(callCount).toBe(2);
    expect(html2).toContain('Version 2');
  });

  it('does not cache routes that contain scope: private loaders', async () => {
    let privateCallCount = 0;
    const memoryCache = createServerMemoryCache();

    const privateLoader = serverLoader(
      async () => {
        privateCallCount++;
        return { user: 'alice' };
      },
      {
        id: 'privateAccountLoader',
        scope: 'private',
        schema: { parse: (d) => d },
      },
    );

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'accountRoute',
          pattern: '/account',
          component: PrivateAccountPage as React.ComponentType<Record<string, unknown>>,
          loaders: [privateLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/account') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/account'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res1.status).toBe(200);
    expect(privateCallCount).toBe(1);
    expect(res1.headers.get('Cache-Control')).toBe('private, no-store, no-cache, no-transform');

    const entry = await memoryCache.get('shell:/account');
    expect(entry).toBeNull();

    const res2 = await handleSsr(new Request('https://example.com/account'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res2.status).toBe(200);
    expect(privateCallCount).toBe(2);
  });

  it('does not cache HTML when shellCache is off', async () => {
    let callCount = 0;
    const memoryCache = createServerMemoryCache();

    const loader = serverLoader(
      async () => {
        callCount++;
        return { count: callCount };
      },
      {
        id: 'countedLoader',
        scope: 'public',
        schema: { parse: (d) => d },
      },
    );

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'testRoute',
          pattern: '/counted',
          component: StaticAboutPage as React.ComponentType<Record<string, unknown>>,
          loaders: [loader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/counted') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    await handleSsr(new Request('https://example.com/counted'), {
      manifest,
      serverMemoryCache: memoryCache,
      shellCache: 'off',
    });
    expect(callCount).toBe(1);

    const entry = await memoryCache.get('shell:/counted');
    expect(entry).toBeNull();

    await handleSsr(new Request('https://example.com/counted'), {
      manifest,
      serverMemoryCache: memoryCache,
      shellCache: 'off',
    });
    expect(callCount).toBe(2);
  });

  it('supports pure static routes with no loaders', async () => {
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'aboutRoute',
          pattern: '/about',
          component: StaticAboutPage as React.ComponentType<Record<string, unknown>>,
        },
      ],
      match(pathname: string) {
        if (pathname === '/about') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/about'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('Cache-Control')).toBe(
      'public, max-age=0, s-maxage=300, stale-while-revalidate=60',
    );

    const entry = await memoryCache.get('shell:/about');
    expect(entry).not.toBeNull();

    const res2 = await handleSsr(new Request('https://example.com/about'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    expect(html2).toContain('About Reknew');
  });

  it('does not cache HTML or emit public Cache-Control when an unhoisted private loader executes', async () => {
    const memoryCache = createServerMemoryCache();
    const publicInfoLoader = serverLoader(async () => ({ title: 'Public Info' }), {
      id: 'pubInfoUnhoistedTest',
      scope: 'public',
      serverStaleTime: 60_000,
    });

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'mixedUnhoistedRoute',
          pattern: '/mixed-unhoisted',
          loaders: [publicInfoLoader],
          component: PageWithUnhoistedPrivateLoader as React.ComponentType<Record<string, unknown>>,
        },
      ],
      match(pathname: string) {
        if (pathname === '/mixed-unhoisted') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/mixed-unhoisted'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('secret@example.com');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store, no-cache');
    expect(await memoryCache.get('shell:/mixed-unhoisted')).toBeNull();
  });

  it('preserves literal __REKNEW_NONCE__ text in rendered HTML content when caching and replaying', async () => {
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'literalNonceRoute',
          pattern: '/literal-nonce',
          component: LiteralNoncePage as React.ComponentType<Record<string, unknown>>,
        },
      ],
      match(pathname: string) {
        if (pathname === '/literal-nonce') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/literal-nonce'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res1.status).toBe(200);
    const html1 = await res1.text();
    expect(html1).toContain('Docs mention __REKNEW_NONCE__ literal');

    const res2 = await handleSsr(new Request('https://example.com/literal-nonce'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res2.status).toBe(200);
    const html2 = await res2.text();
    expect(html2).toContain('Docs mention __REKNEW_NONCE__ literal');
  });

  it('does not rewrite attacker-injected nonce="__REKNEW_NONCE__..." attributes on cached HTML replay and skips caching on Suspense render error', async () => {
    const memoryCache = createServerMemoryCache();

    const attackerManifest: RouteManifest = {
      routes: [
        {
          id: 'attackerNonceRoute',
          pattern: '/attacker-nonce',
          component: AttackerNoncePage as React.ComponentType<Record<string, unknown>>,
        },
        {
          id: 'suspenseErrRoute',
          pattern: '/suspense-err',
          component: SuspenseErrorPage as React.ComponentType<Record<string, unknown>>,
        },
      ],
      match(pathname: string) {
        const route = this.routes.find((r) => r.pattern === pathname);
        return route ? { ...route, params: {} } : null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/attacker-nonce'), {
      manifest: attackerManifest,
      serverMemoryCache: memoryCache,
    });
    expect(res1.status).toBe(200);
    await res1.text();

    const res2 = await handleSsr(new Request('https://example.com/attacker-nonce'), {
      manifest: attackerManifest,
      serverMemoryCache: memoryCache,
    });
    expect(res2.status).toBe(200);
    const csp2 = res2.headers.get('Content-Security-Policy') ?? '';
    const nonce2 = csp2.match(/'nonce-([^']+)'/)?.[1] ?? '';
    const html2 = await res2.text();
    expect(nonce2.length).toBeGreaterThan(0);
    expect(html2).toContain('nonce="__REKNEW_NONCE__"');
    expect(html2).toContain('nonce="__REKNEW_NONCE__00000000000000000000000000000000__"');
    expect(html2).not.toContain(`<script nonce="${nonce2}">alert(1)</script>`);
    expect(html2).not.toContain(`<script nonce="${nonce2}">alert(2)</script>`);

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const errRes = await handleSsr(new Request('https://example.com/suspense-err'), {
        manifest: attackerManifest,
        serverMemoryCache: memoryCache,
      });
      expect(errRes.status).toBe(200);
      await errRes.text();
      expect(errRes.headers.get('Cache-Control')).toContain('no-store');
      expect(await memoryCache.get('shell:/suspense-err')).toBeNull();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('tracks unhoisted public cache hits without misclassifying as STATIC HTML and supports schema-defaulted hoisted STATIC HITs', async () => {
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'unhoistedPubRoute',
          pattern: '/unhoisted-pub',
          component: UnhoistedPublicPage as React.ComponentType<Record<string, unknown>>,
          loaders: [],
        },
        {
          id: 'defaultedSchemaRoute',
          pattern: '/defaulted-schema',
          component: DefaultedSchemaPage as React.ComponentType<Record<string, unknown>>,
          loaders: [
            Object.assign(defaultedSchemaLoader, {
              argsSource: 'literal',
              literalArgs: { page: 1 },
            }),
          ],
        },
      ],
      match(pathname: string) {
        const route = this.routes.find((r) => r.pattern === pathname);
        return route ? { ...route, params: {} } : null;
      },
    };

    const pubRes1 = await handleSsr(new Request('https://example.com/unhoisted-pub'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(pubRes1.status).toBe(200);
    const pubHtml1 = await pubRes1.text();
    expect(pubHtml1).toContain('unhoistedPubHitLoader:{\\"id\\":\\"42\\"}');

    const pubRes2 = await handleSsr(new Request('https://example.com/unhoisted-pub'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(pubRes2.status).toBe(200);
    const pubHtml2 = await pubRes2.text();
    expect(pubHtml2).toContain('unhoistedPubHitLoader:{\\"id\\":\\"42\\"}');
    expect(await memoryCache.get('shell:/unhoisted-pub')).toBeNull();

    const schemaRes1 = await handleSsr(new Request('https://example.com/defaulted-schema'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(schemaRes1.status).toBe(200);
    expect(await schemaRes1.text()).toContain('Page: <!-- -->1');
    expect(await memoryCache.get('shell:/defaulted-schema')).not.toBeNull();

    const schemaRes2 = await handleSsr(new Request('https://example.com/defaulted-schema'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(schemaRes2.status).toBe(200);
    expect(await schemaRes2.text()).toContain('Page: <!-- -->1');
  });

  it('keys initialCache by rawArgs for schema-defaulted public loaders with argsSource none and preserves public HTML caching', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/raw-schema-public') {
          return {
            id: 'rawSchemaPublicRoute',
            pattern: '^/raw-schema-public$',
            params: {},
            component: RawEmptyArgsSchemaPage as React.ComponentType<Record<string, unknown>>,
            loaders: [rawEmptyArgsSchemaLoader],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/raw-schema-public'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toMatch(/public, max-age=0, s-maxage=\d+/);
    const html = await res.text();
    expect(html).toContain('RawPage: <!-- -->1');
    const cacheMatch = html.match(/id="__REKNEW_CACHE__">([\s\S]*?)<\/script>/);
    const cacheJson = JSON.parse(cacheMatch?.[1] ?? '{}');
    expect(cacheJson['rawEmptyArgsSchemaPublicLoader:{}']).toBeDefined();
    expect(cacheJson['rawEmptyArgsSchemaPublicLoader:{"page":1}']).toBeUndefined();
    expect(await memoryCache.get('shell:/raw-schema-public')).not.toBeNull();
  });

  it('emits Cache-Control, Cache-Tag, ETag, and 304 for pure public SSR in serverless mode without serverMemoryCache', async () => {
    const manifest: RouteManifest = {
      routes: [
        {
          id: 'serverless-article',
          pattern: '/serverless-articles/:id',
          component: ServerlessArticlePage as React.ComponentType<Record<string, unknown>>,
          loaders: [serverlessPublicLoader],
        },
      ],
      match(pathname: string) {
        if (pathname.startsWith('/serverless-articles/')) {
          const id = pathname.replace('/serverless-articles/', '');
          const route = this.routes[0];
          if (route) {
            return {
              ...route,
              params: { id },
            };
          }
        }
        return null;
      },
    };

    const firstRes = await handleSsr(new Request('https://example.com/serverless-articles/42'), {
      manifest,
    });

    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get('Cache-Control')).toBe(
      'public, max-age=0, s-maxage=120, stale-while-revalidate=60',
    );
    expect(firstRes.headers.get('Cache-Tag')).toBe('article:42');
    const etag = firstRes.headers.get('ETag');
    expect(etag).toMatch(/^W\/".+"$/);

    const revalidatedRes = await handleSsr(
      new Request('https://example.com/serverless-articles/42', {
        headers: {
          'If-None-Match': etag as string,
        },
      }),
      { manifest },
    );

    expect(revalidatedRes.status).toBe(304);
    expect(revalidatedRes.headers.get('Cache-Control')).toBe(
      'public, max-age=0, s-maxage=120, stale-while-revalidate=60',
    );
    expect(revalidatedRes.headers.get('Cache-Tag')).toBe('article:42');
    expect(revalidatedRes.headers.get('ETag')).toBe(etag);
  });

  it('canonicalizes query parameter ordering and respects cacheQueryIgnore in SSR HTML cache keys', async () => {
    queryRenderCount = 0;
    const memoryCache = createServerMemoryCache();

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'query-page',
          pattern: '^/search$',
          component: QueryRenderCountPage as React.ComponentType<Record<string, unknown>>,
          loaders: [],
        },
      ],
      match(pathname: string) {
        if (pathname === '/search') {
          return {
            ...(this.routes[0] as RouteManifest['routes'][number]),
            params: {},
          };
        }
        return null;
      },
    };

    const res1 = await handleSsr(new Request('https://example.com/search?b=2&a=1'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res1.status).toBe(200);
    expect(queryRenderCount).toBe(1);

    const res2 = await handleSsr(new Request('https://example.com/search?a=1&b=2'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res2.status).toBe(200);
    expect(queryRenderCount).toBe(1);

    const res3 = await handleSsr(new Request('https://example.com/search?utm_source=x'), {
      manifest,
      serverMemoryCache: memoryCache,
      cacheQueryIgnore: ['utm_source', 'fbclid'],
    });
    expect(res3.status).toBe(200);
    expect(queryRenderCount).toBe(2);

    const res4 = await handleSsr(new Request('https://example.com/search?fbclid=y'), {
      manifest,
      serverMemoryCache: memoryCache,
      cacheQueryIgnore: ['utm_source', 'fbclid'],
    });
    expect(res4.status).toBe(200);
    expect(queryRenderCount).toBe(2);
  });

  it('invalidates shell:/... SSR cache for tagless public loaders on invalidate(loader, args) and invalidate(loader)', async () => {
    const memoryCache = createServerMemoryCache();
    noTagVersion = 1;

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'noTagRoute',
          pattern: '/no-tag',
          component: NoTagPublicPage as React.ComponentType<Record<string, unknown>>,
          loaders: [wrappedNoTagPublicLoader],
        },
      ],
      match: (pathname: string) =>
        pathname === '/no-tag'
          ? {
              id: 'noTagRoute',
              pattern: '/no-tag',
              params: {},
              component: NoTagPublicPage as React.ComponentType<Record<string, unknown>>,
              loaders: [wrappedNoTagPublicLoader],
            }
          : null,
    };

    const res1 = await handleSsr(new Request('https://example.com/no-tag'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('Cache-Tag')).toBeNull();
    expect(await res1.text()).toContain('Version 1');

    noTagVersion = 2;
    const invByKeyAction = serverAction(
      async () => {
        invalidate(noTagPublicLoader, { id: '1' });
        return { ok: true };
      },
      { id: 'invNoTagByKeyAction' },
    );

    const actRes1 = await handleAction(
      new Request('https://example.com/_reknew/action/invNoTagByKeyAction', {
        method: 'POST',
        headers: { 'X-Reknew-Request': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ args: {}, activeLoaders: [] }),
      }),
      {
        actions: { invNoTagByKeyAction: invByKeyAction },
        loaders: { noTagPublicShellLoader: noTagPublicLoader },
        memoryCache,
      },
    );
    expect(actRes1.status).toBe(200);

    const res2 = await handleSsr(new Request('https://example.com/no-tag'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get('Cache-Tag')).toBeNull();
    expect(await res2.text()).toContain('Version 2');

    noTagVersion = 3;
    const invBareAction = serverAction(
      async () => {
        invalidate(noTagPublicLoader);
        return { ok: true };
      },
      { id: 'invNoTagBareAction' },
    );

    const actRes2 = await handleAction(
      new Request('https://example.com/_reknew/action/invNoTagBareAction', {
        method: 'POST',
        headers: { 'X-Reknew-Request': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ args: {}, activeLoaders: [] }),
      }),
      {
        actions: { invNoTagBareAction: invBareAction },
        loaders: { noTagPublicShellLoader: noTagPublicLoader },
        memoryCache,
      },
    );
    expect(actRes2.status).toBe(200);

    const res3 = await handleSsr(new Request('https://example.com/no-tag'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(res3.status).toBe(200);
    expect(await res3.text()).toContain('Version 3');
  });

  it('emits onLog telemetry once when STATIC MISS computes an ETag matching If-None-Match and returns 304', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/etag-miss-304') {
          return {
            id: 'etag-miss-304',
            pattern: '/etag-miss-304',
            params: {},
            component: NoTagPublicPage,
            loaders: [wrappedNoTagPublicLoader],
          };
        }
        return null;
      },
    };

    const firstRes = await handleSsr(new Request('https://example.com/etag-miss-304'), {
      manifest,
      serverMemoryCache: memoryCache,
    });
    expect(firstRes.status).toBe(200);
    const etag = firstRes.headers.get('etag');
    expect(etag).toBeTruthy();

    await memoryCache.clear();
    const onLog = vi.fn();

    const secondRes = await handleSsr(
      new Request('https://example.com/etag-miss-304', {
        headers: { 'if-none-match': etag ?? '' },
      }),
      {
        manifest,
        serverMemoryCache: memoryCache,
        onLog,
      },
    );
    expect(secondRes.status).toBe(304);
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'ssr',
        mode: 'STATIC',
        status: 'MISS',
        path: '/etag-miss-304',
      }),
    );
  });

  it('strips cacheQueryIgnore params from RouterRoot searchParams during SSR HTML caching', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/query-sanitized') {
          return {
            id: 'query-sanitized',
            pattern: '/query-sanitized',
            params: {},
            component: QueryParamsEchoPage,
            loaders: [],
          };
        }
        return null;
      },
    };

    const res = await handleSsr(
      new Request('https://example.com/query-sanitized?utm_source=fb&q=react'),
      {
        manifest,
        serverMemoryCache: memoryCache,
        cacheQueryIgnore: ['utm_source'],
      },
    );

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('q=react');
    expect(html).not.toContain('utm_source');
    expect(html).not.toContain('fb');
  });

  it('passes sanitized effectiveSearchParams to searchParams loaders under cacheQueryIgnore and caches under canonical shell key', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [
        {
          id: 'search-all',
          pattern: '/search-all',
          component: SearchAllPage,
          loaders: [searchAllPublicLoader],
        },
      ],
      match: (p) =>
        p === '/search-all'
          ? {
              id: 'search-all',
              pattern: '/search-all',
              params: {},
              component: SearchAllPage,
              loaders: [searchAllPublicLoader],
            }
          : null,
    };

    const res = await handleSsr(
      new Request('https://example.com/search-all?utm_source=fb&q=react'),
      {
        manifest,
        serverMemoryCache: memoryCache,
        cacheQueryIgnore: ['utm_source'],
      },
    );

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('"searchAllPublicLoader:{\\"q\\":\\"react\\"}"');
    expect(html).not.toContain('utm_source');
    expect(memoryCache.get('shell:/search-all?q=react')).toBeDefined();
  });

  it('supports serverSwrTime on route loaders and ssr.staleWhileRevalidateMs on SSR Cache-Control', async () => {
    const swrCache = createServerMemoryCache();

    const swrManifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/swr-3600') {
          return {
            id: 'swr-3600',
            pattern: '/swr-3600',
            params: {},
            component: HighSwrConfiguredPage,
            loaders: [highSwrConfiguredLoader],
          };
        }
        if (pathname === '/swr-zero') {
          return {
            id: 'swr-zero',
            pattern: '/swr-zero',
            params: {},
            component: NoSwrConfiguredPage,
            loaders: [noSwrConfiguredLoader],
          };
        }
        return null;
      },
    };

    const missRes = await handleSsr(new Request('https://example.com/swr-3600'), {
      manifest: swrManifest,
      serverMemoryCache: swrCache,
    });
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get('cache-control')).toContain('stale-while-revalidate=3600');

    const hitRes = await handleSsr(new Request('https://example.com/swr-3600'), {
      manifest: swrManifest,
      serverMemoryCache: swrCache,
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get('cache-control')).toContain('stale-while-revalidate=3600');

    const zeroSwrRes = await handleSsr(new Request('https://example.com/swr-zero'), {
      manifest: swrManifest,
      serverMemoryCache: swrCache,
      staleWhileRevalidateMs: 0,
    } as never);
    expect(zeroSwrRes.status).toBe(200);
    expect(zeroSwrRes.headers.get('cache-control')).not.toContain('stale-while-revalidate');
  });
});

const highSwrConfiguredLoader = serverLoader(async () => ({ ok: true }), {
  id: 'highSwrPublicLoader',
  scope: 'public',
  serverStaleTime: 60_000,
  serverSwrTime: 3600_000,
} as never);

function HighSwrConfiguredPage() {
  const d = highSwrConfiguredLoader.read();
  return <div>SWR 3600: {String(d.ok)}</div>;
}

const noSwrConfiguredLoader = serverLoader(async () => ({ ok: true }), {
  id: 'noSwrDefaultPublicLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

function NoSwrConfiguredPage() {
  const d = noSwrConfiguredLoader.read();
  return <div>SWR Default: {String(d.ok)}</div>;
}

function QueryParamsEchoPage({ searchParams }: { searchParams: URLSearchParams }) {
  return <div data-testid="qs-echo">{searchParams.toString()}</div>;
}

let noTagVersion = 1;

const noTagPublicLoader = serverLoader(
  async (_args: { id: string }) => ({ label: `Version ${noTagVersion}` }),
  {
    id: 'noTagPublicShellLoader',
    scope: 'public',
    serverStaleTime: 60_000,
  },
);

const wrappedNoTagPublicLoader = Object.defineProperties(
  (a: unknown) => noTagPublicLoader(a as { id: string }),
  Object.getOwnPropertyDescriptors(noTagPublicLoader),
) as unknown as typeof noTagPublicLoader;
Object.assign(wrappedNoTagPublicLoader, {
  argsSource: 'literal' as const,
  literalArgs: { id: '1' },
});

function NoTagPublicPage() {
  const data = noTagPublicLoader.read({ id: '1' });
  return <div>{data.label}</div>;
}

let queryRenderCount = 0;

function QueryRenderCountPage() {
  queryRenderCount += 1;
  return <div>Render {queryRenderCount}</div>;
}

const serverlessPublicLoader = serverLoader(
  async ({ id }: { id: string }) => ({ id, title: `Serverless ${id}` }),
  {
    id: 'serverlessPublicArticleLoader',
    scope: 'public',
    serverStaleTime: 120_000,
    cacheTag: ({ id }: { id: string }) => [ArticleTag(id)],
  },
);

function ServerlessArticlePage() {
  const article = serverlessPublicLoader.read({ id: '42' });
  return <div>{article.title}</div>;
}

function AttackerNoncePage() {
  return (
    <div
      // biome-ignore lint/security/noDangerouslySetInnerHtml: testing HTML injection defense
      dangerouslySetInnerHTML={{
        __html:
          '<script nonce="__REKNEW_NONCE__">alert(1)</script><script nonce="__REKNEW_NONCE__00000000000000000000000000000000__">alert(2)</script>',
      }}
    />
  );
}

function ThrowingBoundaryChild(): React.ReactNode {
  throw new Error('Suspense child boom');
}

function SuspenseErrorPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <ThrowingBoundaryChild />
    </Suspense>
  );
}

const unhoistedPubLoader = serverLoader(
  async ({ id }: { id: string }) => ({ id, title: `Item ${id}` }),
  {
    id: 'unhoistedPubHitLoader',
    scope: 'public',
    serverStaleTime: 60_000,
    cacheTag: (args: { id: string }) => [ArticleTag(args.id)],
  },
);

function UnhoistedPublicPage() {
  const item = unhoistedPubLoader.read({ id: '42' });
  return <div>Item: {item.title}</div>;
}

const PageNumTag = createTag((p: string) => `page:${p}`);

const defaultedSchemaLoader = serverLoader(
  async (args: { page: number }) => ({ page: args.page }),
  {
    id: 'defaultedSchemaPublicLoader',
    scope: 'public',
    schema: {
      parse: (raw: unknown) => {
        const obj = (raw ?? {}) as { page?: number };
        return { page: obj.page ?? 1 };
      },
    },
    cacheTag: (args: { page: number }) => [PageNumTag(args.page.toFixed(0))],
  },
);

function DefaultedSchemaPage() {
  const data = defaultedSchemaLoader.read({ page: 1 });
  return <div>Page: {data.page}</div>;
}

const rawEmptyArgsSchemaLoader = Object.assign(
  serverLoader(async (args: { page?: number }) => ({ page: args.page ?? 1 }), {
    id: 'rawEmptyArgsSchemaPublicLoader',
    scope: 'public',
    serverStaleTime: 60_000,
    schema: {
      parse: (raw: unknown) => {
        const obj = (raw ?? {}) as { page?: number };
        return { page: obj.page ?? 1 };
      },
    },
  }),
  { argsSource: 'none' as const },
);

function RawEmptyArgsSchemaPage() {
  const data = rawEmptyArgsSchemaLoader.read({} as { page: number });
  return <div>RawPage: {data.page}</div>;
}

const searchAllPublicLoader = Object.assign(
  serverLoader(async (args: Record<string, string>) => ({ q: args.q ?? '' }), {
    id: 'searchAllPublicLoader',
    scope: 'public',
    serverStaleTime: 60_000,
  }),
  { argsSource: 'searchParams' as const },
);

function SearchAllPage({ searchParams }: { searchParams: URLSearchParams }) {
  const args = Object.fromEntries(searchParams.entries());
  const data = searchAllPublicLoader.read(args);
  return <div data-testid="search-all">{data.q}</div>;
}
