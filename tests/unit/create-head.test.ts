import { describe, expect, it } from 'vitest';
import * as headRuntime from '../../packages/reknew/src/runtime/react/head';
import { createHead, renderHeadElements } from '../../packages/reknew/src/runtime/react/head';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';

describe('createHead and renderHeadElements', () => {
  it('creates head definition with server loader and resolves metadata', async () => {
    const postLoader = serverLoader(
      async (args: { id: string }) => {
        return {
          title: `Post ${args.id}`,
          summary: 'A wonderful article',
          cover: '/images/cover.jpg',
        };
      },
      {
        id: 'postLoader',
        scope: 'public',
        schema: {
          parse: (d: { id: string }) => d,
        },
      },
    );

    const head = createHead(
      postLoader,
      ({ params }) => ({ id: params.id }),
      ({ data, params }) => ({
        title: `${data.title} | Blog`,
        meta: [
          { name: 'description', content: data.summary },
          { property: 'og:title', content: data.title },
        ],
        links: [
          {
            rel: 'canonical',
            href: `https://example.com/posts/${params.id}`,
          },
        ],
        preloadImages: data.cover ? [data.cover] : [],
      }),
    );

    expect(head.loader).toBe(postLoader);
    expect(typeof head.getArgs).toBe('function');
    expect(typeof head.resolve).toBe('function');

    const args = head.getArgs?.({
      params: { id: '42' },
      searchParams: new URLSearchParams(),
    });
    expect(args).toEqual({ id: '42' });

    const metadata = await head.resolve({
      data: {
        title: 'Post 42',
        summary: 'A wonderful article',
        cover: '/images/cover.jpg',
      },
      params: { id: '42' },
      searchParams: new URLSearchParams(),
    });

    expect(metadata.title).toBe('Post 42 | Blog');
    expect(metadata.preloadImages).toEqual(['/images/cover.jpg']);

    const html = renderHeadElements(metadata);
    expect(html).toContain('<title>Post 42 | Blog</title>');
    expect(html).toContain('<meta name="description" content="A wonderful article"/>');
    expect(html).toContain('<meta property="og:title" content="Post 42"/>');
    expect(html).toContain('<link rel="canonical" href="https://example.com/posts/42"/>');
    expect(html).toContain(
      '<link rel="preload" as="image" href="/images/cover.jpg" fetchpriority="high"/>',
    );
  });

  it('supports 2-argument overload inferring arguments directly or for parameterless loaders', async () => {
    const listLoader = serverLoader(
      async () => {
        return [{ id: '1', title: 'Post 1' }];
      },
      {
        id: 'listLoader',
        scope: 'public',
      },
    );

    const head = createHead(listLoader, ({ data }) => ({
      title: `Latest: ${data.length} items`,
    }));

    expect(head.loader).toBe(listLoader);
    expect(typeof head.resolve).toBe('function');

    const metadata = await head.resolve({
      data: [{ id: '1', title: 'Post 1' }],
      params: {},
      searchParams: new URLSearchParams(),
    });
    expect(metadata.title).toBe('Latest: 1 items');
  });

  it('creates static/params-only head definition without server loader', async () => {
    const head = createHead(({ params, searchParams }) => ({
      title: `Search: ${searchParams.get('q')} in ${params.category}`,
      meta: [{ name: 'robots', content: 'noindex' }],
    }));

    expect(head.loader).toBeUndefined();
    expect(head.getArgs).toBeUndefined();

    const metadata = await head.resolve({
      params: { category: 'books' },
      searchParams: new URLSearchParams('q=react'),
    });

    expect(metadata.title).toBe('Search: react in books');
    expect(metadata.meta).toEqual([{ name: 'robots', content: 'noindex' }]);

    const html = renderHeadElements(metadata);
    expect(html).toContain('<title>Search: react in books</title>');
    expect(html).toContain('<meta name="robots" content="noindex"/>');
  });

  it('escapes HTML special characters in title and attributes to prevent XSS', () => {
    const metadata = {
      title: '<script>alert(1)</script> & "Dangerous"',
      meta: [
        {
          name: 'description',
          content: '"><script>attack()</script>',
        },
      ],
      links: [
        {
          rel: 'alternate',
          href: 'https://example.com?a=1&b=2',
        },
      ],
    };

    const html = renderHeadElements(metadata);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Dangerous&quot;');
    expect(html).toContain('content="&quot;&gt;&lt;script&gt;attack()&lt;/script&gt;"');
    expect(html).toContain('href="https://example.com?a=1&amp;b=2"');
  });

  it('filters out invalid HTML attribute names in meta and links while preserving valid ones', () => {
    const metadata = {
      meta: [
        {
          name: 'description',
          'onload=alert(1) x': 'evil',
          '"><script>': 'evil',
          '123bad': 'evil',
          content: 'safe',
        },
      ],
      links: [
        {
          rel: 'canonical',
          'bad attr': 'evil',
          'data-href-lang': 'en-US',
          href: 'https://example.com',
        },
      ],
    };

    const html = renderHeadElements(metadata);
    expect(html).toContain('<meta name="description" content="safe"/>');
    expect(html).toContain(
      '<link rel="canonical" data-href-lang="en-US" href="https://example.com"/>',
    );
    expect(html).not.toContain('onload');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('123bad');
    expect(html).not.toContain('bad attr');
  });

  it('supports 2-argument createHead overload with compiled LoaderClientProxy object', async () => {
    const proxy = __createLoaderProxy<{ id: string }, { title: string }>('postProxyLoader', {
      scope: 'public',
      staleTime: 60_000,
      gcTime: 300_000,
      revalidateOnFocus: true,
    });

    const head = createHead(proxy, ({ data }) => ({
      title: `Proxy: ${data.title}`,
    }));

    expect(head.loader).toBe(proxy);
    expect(typeof head.resolve).toBe('function');

    const meta = await head.resolve({
      data: { title: 'Hello' },
      params: { id: '1' },
      searchParams: new URLSearchParams(),
    });
    expect(meta.title).toBe('Proxy: Hello');
  });

  it('blocks on* event-handler attributes, skips null/undefined, coerces primitives, and skips empty preloadImages', () => {
    const html = renderHeadElements({
      meta: [
        {
          name: 'description',
          onload: 'alert(1)',
          onerror: 'alert(2)',
          ONCLICK: 'alert(3)',
          content: 123 as unknown as string,
          optional: null as unknown as string,
        },
      ],
      links: [
        {
          rel: 'icon',
          onfocus: 'xss()',
          href: '/favicon.ico',
        },
      ],
      preloadImages: ['', '/images/valid.webp'],
    });

    expect(html).toContain('<meta name="description" content="123"/>');
    expect(html).toContain('<link rel="icon" href="/favicon.ico"/>');
    expect(html).toContain(
      '<link rel="preload" as="image" href="/images/valid.webp" fetchpriority="high"/>',
    );
    expect(html).not.toContain('onload');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('ONCLICK');
    expect(html).not.toContain('onfocus');
    expect(html).not.toContain('optional');
    expect(html).not.toContain('href=""');
  });

  it('blocks dangerous URL schemes in links, preloadImages, and meta refresh', () => {
    const html = renderHeadElements({
      links: [
        { rel: 'canonical', href: 'javascript:alert(1)' },
        { rel: 'icon', href: '  j\u0000avascript:alert(2)' },
        { rel: 'preload', as: 'image', imagesrcset: 'vbscript:msgbox(1) 1x' },
        { rel: 'stylesheet', href: 'data:text/html,<script>alert(3)</script>' },
        { rel: 'canonical', href: 'https://example.com/safe' },
      ],
      meta: [
        { 'http-equiv': 'refresh', content: '0;url=javascript:alert(4)' },
        { 'http-equiv': 'refresh', content: "0; url='javascript:alert(4b)' " },
        { 'http-equiv': 'refresh', content: '0,url=javascript:alert(4c)' },
        { 'http-equiv': 'refresh', content: '0;javascript:alert(4d)' },
        { 'http-equiv': 'refresh', content: '0,javascript:alert(4e)' },
        { 'http-equiv': 'refresh', content: '0;url=javascript:alert(4f)\n//x' },
        { 'http-equiv': 'refresh', content: '5;url=https://example.com/next' },
      ],
      preloadImages: ['javascript:alert(5)', '/images/safe.png'],
    });

    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('vbscript:');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('href="https://example.com/safe"');
    expect(html).toContain('content="5;url=https://example.com/next"');
    expect(html).toContain('href="/images/safe.png"');
  });

  it('enforces an explicit URL scheme allowlist and blocks dangerous data: sub-types', () => {
    const html = renderHeadElements({
      links: [
        { rel: 'icon', href: 'data:image/svg+xml,<svg onload=alert(1)>' },
        { rel: 'alternate', href: 'data:application/xhtml+xml,<html/>' },
        { rel: 'preload', as: 'script', href: 'data:text/javascript,alert(1)' },
        { rel: 'canonical', href: 'https://example.com/ok' },
        { rel: 'author', href: 'mailto:admin@example.com' },
        { rel: 'alternate', href: '/posts/12:30' },
      ],
    });

    expect(html).not.toContain('data:image/svg+xml');
    expect(html).not.toContain('data:application/xhtml+xml');
    expect(html).not.toContain('data:text/javascript');
    expect(html).toContain('href="https://example.com/ok"');
    expect(html).toContain('href="mailto:admin@example.com"');
    expect(html).toContain('href="/posts/12:30"');
  });

  it('merges multi-layer HeadMetadata with titleTemplate, links deduplication, and multi-entry same-layer og:image', () => {
    const mergeFn = (
      headRuntime as unknown as {
        mergeHeadMetadata?: (layers: ReadonlyArray<unknown>) => Record<string, unknown>;
      }
    ).mergeHeadMetadata;
    expect(mergeFn).toBeTypeOf('function');

    const merged = mergeFn?.([
      {
        title: 'Site Home',
        titleTemplate: '%s | Chobozipsa',
        meta: [
          { name: 'description', content: 'Layout desc' },
          { property: 'og:image', content: 'https://example.com/default.png' },
        ],
        links: [
          { rel: 'manifest', href: '/site.webmanifest' },
          { rel: 'icon', href: '/favicon.ico' },
          { rel: 'preconnect', href: 'https://cdn.example.com' },
          { rel: 'canonical', href: 'https://example.com/' },
        ],
        scripts: [{ id: 'org-ld', type: 'application/ld+json', json: { '@type': 'Organization' } }],
      },
      {
        title: 'About',
        meta: [
          { name: 'description', content: 'About page' },
          { property: 'og:image', content: 'https://example.com/a.png' },
          { property: 'og:image', content: 'https://example.com/b.png' },
        ],
        links: [{ rel: 'canonical', href: 'https://example.com/about' }],
        scripts: [{ id: 'org-ld', type: 'application/ld+json', json: { '@type': 'WebPage' } }],
      },
    ]);

    expect(merged?.title).toBe('About | Chobozipsa');
    expect(merged?.meta).toEqual([
      { name: 'description', content: 'About page' },
      { property: 'og:image', content: 'https://example.com/a.png' },
      { property: 'og:image', content: 'https://example.com/b.png' },
    ]);
    expect(merged?.links).toEqual([
      { rel: 'manifest', href: '/site.webmanifest' },
      { rel: 'icon', href: '/favicon.ico' },
      { rel: 'preconnect', href: 'https://cdn.example.com' },
      { rel: 'canonical', href: 'https://example.com/about' },
    ]);
    expect(merged?.scripts).toEqual([
      { id: 'org-ld', type: 'application/ld+json', json: { '@type': 'WebPage' } },
    ]);
  });

  it('renders JSON-LD safely and injects nonce into external and inline scripts while blocking javascript src', () => {
    const html = (
      renderHeadElements as unknown as (
        meta: Record<string, unknown>,
        opts?: { nonce?: string },
      ) => string
    )(
      {
        title: 'Scripts Test',
        scripts: [
          {
            id: 'ld-post',
            type: 'application/ld+json',
            json: { '@context': 'https://schema.org', text: '</script><script>alert(1)</script>' },
          },
          {
            id: 'sdk',
            src: 'https://cdn.example.com/sdk.js',
            async: true,
            defer: true,
          },
          {
            src: 'javascript:alert(2)',
          },
          {
            id: 'boot',
            inline: 'window.__OK__ = 1;</script>',
          },
        ],
      },
      { nonce: 'abc123' },
    );

    expect(html).toContain('<script type="application/ld+json" id="ld-post">');
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('\\u003c/script');
    expect(html).toContain(
      '<script src="https://cdn.example.com/sdk.js" async defer nonce="abc123" id="sdk"></script>',
    );
    expect(html).not.toContain('javascript:alert(2)');
    expect(html).toContain(
      '<script nonce="abc123" id="boot">window.__OK__ = 1;<\\/script></script>',
    );
  });
});
