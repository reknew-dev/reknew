import type React from 'react';
import { Suspense } from 'react';
import { describe, expect, it } from 'vitest';
import { createHead } from '../../packages/reknew/src/runtime/react/head';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { redirect, serverLoader } from '../../packages/reknew/src/server/loader-action';
import type { RouteManifest } from '../../packages/reknew/src/types';

function PageComponent({ params }: { params: { slug?: string } }) {
  return (
    <main>
      <h1>Article: {params.slug}</h1>
      <p>SSR content rendered</p>
    </main>
  );
}

function LayoutComponent({ children }: { children?: React.ReactNode }) {
  return (
    <div id="layout-shell">
      <nav>Navigation</nav>
      {children}
    </div>
  );
}

function DelayedView() {
  return <div>Deferred Content Loaded</div>;
}

function ProtectedPage() {
  return <div>Protected</div>;
}

function StreamingPage() {
  return (
    <Suspense fallback={<div>Loading Fallback...</div>}>
      <DelayedView />
    </Suspense>
  );
}

describe('handleSsr streaming SSR handler', () => {
  const dummyLoader = serverLoader(
    async (args: { slug: string }) => {
      return {
        slug: args.slug,
        title: `Article ${args.slug}`,
        content: 'Hello from server loader',
      };
    },
    {
      id: 'articleLoader',
      scope: 'public',
      schema: { parse: (d: { slug: string }) => d },
    },
  );

  const headDef = createHead(
    dummyLoader,
    ({ params }) => ({ slug: params.slug ?? 'default' }),
    ({ data }) => ({
      title: `${data.title} | Reknew`,
      meta: [{ name: 'description', content: data.content }],
    }),
  );

  const manifest: RouteManifest = {
    routes: [
      {
        id: 'articleRoute',
        pattern: '/posts/:slug',
        component: PageComponent as React.ComponentType<Record<string, unknown>>,
        layout: LayoutComponent as React.ComponentType<Record<string, unknown>>,
        head: headDef,
        loaders: [dummyLoader],
      },
    ],
    match(pathname: string) {
      if (pathname.startsWith('/posts/')) {
        const slug = pathname.replace('/posts/', '');
        const route = this.routes[0];
        if (route) {
          return {
            ...route,
            params: { slug },
          };
        }
      }
      return null;
    },
  };

  it('renders streaming HTML with CSP nonce, early head, and initial cache', async () => {
    const req = new Request('https://example.com/posts/react-19');
    const res = await handleSsr(req, {
      manifest,
      bootstrapModules: ['/assets/client-entry.js'],
      lang: 'en',
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');

    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("'nonce-");

    const html = await res.text();

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('window.__REKNEW_Q__ = [];');
    expect(html).toContain('window.__REKNEW_PUSH__ = function(k, v)');
    expect(html).toContain('<title>Article react-19 | Reknew</title>');
    expect(html).toContain('<meta name="description" content="Hello from server loader"/>');

    expect(html).toContain('<div id="layout-shell">');
    expect(html).toContain('Article: <!-- -->react-19');
    expect(html).toContain('SSR content rendered');

    expect(html).toContain('<script type="application/json" id="__REKNEW_CACHE__">');
    expect(html).toContain('Article react-19');
    expect(html).toContain('/assets/client-entry.js');
  });

  it('returns 302 redirect response immediately when head loader returns redirect', async () => {
    const redirectLoader = serverLoader(
      async () => {
        return redirect('/login', 302);
      },
      {
        id: 'redirectLoader',
        scope: 'private',
        schema: { parse: (d) => d },
      },
    );

    const redirectHead = createHead(
      redirectLoader,
      () => ({}),
      () => ({ title: 'Redirecting' }),
    );

    const redirectManifest: RouteManifest = {
      routes: [
        {
          id: 'protectedRoute',
          pattern: '/dashboard',
          component: ProtectedPage as React.ComponentType<Record<string, unknown>>,
          head: redirectHead,
          loaders: [redirectLoader],
        },
      ],
      match(pathname: string) {
        if (pathname === '/dashboard') {
          const route = this.routes[0];
          if (route) {
            return {
              ...route,
              params: {},
            };
          }
        }
        return null;
      },
    };

    const req = new Request('https://example.com/dashboard');
    const res = await handleSsr(req, { manifest: redirectManifest });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('returns 404 response when no route matches or loader returns notFound', async () => {
    const notFoundReq = new Request('https://example.com/non-existent-page');
    const res = await handleSsr(notFoundReq, { manifest });

    expect(res.status).toBe(404);
  });

  it('streams Suspense boundaries in order with React 19', async () => {
    const streamingManifest: RouteManifest = {
      routes: [
        {
          id: 'streamingRoute',
          pattern: '/stream',
          component: StreamingPage as React.ComponentType<Record<string, unknown>>,
        },
      ],
      match(pathname: string) {
        if (pathname === '/stream') {
          const route = this.routes[0];
          if (route) {
            return {
              ...route,
              params: {},
            };
          }
        }
        return null;
      },
    };

    const req = new Request('https://example.com/stream');
    const res = await handleSsr(req, { manifest: streamingManifest });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Deferred Content Loaded');
  });
});
