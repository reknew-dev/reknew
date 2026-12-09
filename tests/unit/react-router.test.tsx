import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { lazy, type ReactNode, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { ingestInitialCache } from '../../packages/reknew/src/runtime/client-entry';
import { loadedChunks } from '../../packages/reknew/src/runtime/react/client-telemetry';
import { createHead } from '../../packages/reknew/src/runtime/react/head';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import {
  RouterRoot,
  setReloadRequired,
  useBlocker,
  useParams,
  useRouter,
  useSearchParams,
} from '../../packages/reknew/src/runtime/react/router';
import { __createLoaderProxy } from '../../packages/reknew/src/runtime/react/use-loader-data';
import type {
  AnyServerLoader,
  NotFoundEnvelope,
  RedirectEnvelope,
  RouteManifest,
  ServerLoader,
} from '../../packages/reknew/src/types';
import { allowExpectedError } from '../setup-integrity-gate';

function TestProfilePage() {
  const params = useParams<{ username: string }>();
  return <div data-testid="profile-page">User: {params.username}</div>;
}

function TestNotFound() {
  return <div data-testid="not-found-view">404 Custom Not Found</div>;
}

function TestLayout({ children }: { children: ReactNode }) {
  return (
    <div data-testid="test-layout">
      <header>Header</header>
      <main>{children}</main>
    </div>
  );
}

function TestNavButton({ to }: { to: string }) {
  const { navigate, isNavigating } = useRouter();
  return (
    <button type="button" data-testid="nav-button" onClick={() => navigate(to)}>
      {isNavigating ? 'Navigating...' : 'Go'}
    </button>
  );
}

const redirectEnvelope: RedirectEnvelope = {
  $type: 'redirect',
  location: '/users/redirected-user',
};

function ComponentThrowingRedirect(): ReactNode {
  throw redirectEnvelope;
}

const notFoundEnvelope: NotFoundEnvelope = {
  $type: 'notFound',
};

function ComponentThrowingNotFound(): ReactNode {
  throw notFoundEnvelope;
}

function PropsBasedPostPage({ params }: { params: { postId: string } }) {
  return <div data-testid="props-post-page">Post ID from props: {params.postId}</div>;
}

function CustomLoading() {
  return <div data-testid="custom-loading">Loading route...</div>;
}

let activeSuspensePromise: Promise<string> | null = null;
let persistentMountCount = 0;
let persistentUnmountCount = 0;
let nestedOuterMounts = 0;
let nestedInnerMounts = 0;

function PersistentRootLayout({ children }: { children: ReactNode }) {
  const [clicks, setClicks] = useState(0);
  const { navigate } = useRouter();
  useEffect(() => {
    persistentMountCount += 1;
    return () => {
      persistentUnmountCount += 1;
    };
  }, []);

  return (
    <div data-testid="persistent-root">
      <button type="button" data-testid="layout-inc" onClick={() => setClicks((c) => c + 1)}>
        clicks:{clicks}
      </button>
      <button type="button" data-testid="go-cart" onClick={() => navigate('/cart')}>
        Cart
      </button>
      <main>{children}</main>
    </div>
  );
}

function PersistentHomePage() {
  return <div data-testid="home-view">Home View</div>;
}

function PersistentCartPage() {
  return <div data-testid="cart-view">Cart View</div>;
}

function NestedOuterLayout({ children }: { children: ReactNode }) {
  const { navigate } = useRouter();
  useEffect(() => {
    nestedOuterMounts += 1;
  }, []);
  return (
    <div data-testid="outer-layout">
      <button
        type="button"
        data-testid="go-settings"
        onClick={() => navigate('/dashboard/settings')}
      >
        Settings
      </button>
      {children}
    </div>
  );
}

function NestedDashboardLayout({ children }: { children: ReactNode }) {
  useEffect(() => {
    nestedInnerMounts += 1;
  }, []);
  return <section data-testid="dashboard-layout">{children}</section>;
}

function NestedOverviewPage() {
  return <div data-testid="overview-page">Overview</div>;
}

function NestedSettingsPage() {
  return <div data-testid="settings-page">Settings</div>;
}

function SlowPage() {
  const value = activeSuspensePromise ? React.use(activeSuspensePromise) : 'Done';
  return <div data-testid="slow-page">{value}</div>;
}

const csrRedirectLoaderProxy = __createLoaderProxy<Record<string, never>, unknown>(
  'csrRedirectLoader',
  { scope: 'private' },
);
const csrNotFoundLoaderProxy = __createLoaderProxy<Record<string, never>, unknown>(
  'csrNotFoundLoader',
  { scope: 'public' },
);

function CsrRedirectPage() {
  csrRedirectLoaderProxy.read({});
  return <div data-testid="csr-redirect-page">Should not render</div>;
}

function CsrNotFoundPage() {
  csrNotFoundLoaderProxy.read({});
  return <div data-testid="csr-notfound-page">Should not render</div>;
}

const homeLoaderProxy = __createLoaderProxy<Record<string, never>, unknown>('homeLoader', {
  scope: 'public',
});
const cartLoaderProxy = __createLoaderProxy<Record<string, never>, unknown>('cartLoader', {
  scope: 'private',
});
const asyncHeadLoaderProxy = __createLoaderProxy<{ postId: string }, { title: string }>(
  'asyncHeadLoader',
  { scope: 'public' },
);

function LayoutThrowingRedirect(_props: { children?: ReactNode }): ReactNode {
  throw redirectEnvelope;
}

function LayoutThrowingError(_props: { children?: ReactNode }): ReactNode {
  throw new Error('Layout boom');
}

function CustomErrorFallback({ error }: { error: unknown; reset: () => void }) {
  return <div data-testid="custom-error">{String(error)}</div>;
}

function AsyncHeadPostPage({ params }: { params: { postId: string } }) {
  const post = asyncHeadLoaderProxy.read({ postId: params.postId });
  return <div data-testid="async-head-page">{post.title}</div>;
}

const mockManifest: RouteManifest = {
  routes: [
    {
      id: 'home',
      pattern: '^/$',
      component: () => <div data-testid="home-page">Home Page</div>,
    },
    {
      id: 'user-profile',
      pattern: '^/users/([^/]+)/?$',
      component: TestProfilePage,
      layout: TestLayout,
    },
  ],
  match: (pathname: string) => {
    if (pathname === '/') {
      return {
        id: 'home',
        pattern: '^/$',
        params: {} as Record<string, string>,
        component: () => <div data-testid="home-page">Home Page</div>,
      };
    }
    const match = pathname.match(/^\/users\/([^/]+)\/?$/);
    if (match?.[1]) {
      return {
        id: 'user-profile',
        pattern: '^/users/([^/]+)/?$',
        params: { username: match[1] } as Record<string, string>,
        component: TestProfilePage,
        layout: TestLayout,
      };
    }
    return null;
  },
};

describe('RouterRoot & hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.pushState({}, '', '/');
  });

  afterEach(() => {
    cleanup();
  });

  it('provides route params via useParams()', () => {
    render(<RouterRoot manifest={mockManifest} initialPath="/users/antigravity" />);

    expect(screen.getByTestId('profile-page').textContent).toBe('User: antigravity');
    expect(screen.getByTestId('test-layout')).not.toBeNull();
  });

  it('updates pathname and params on navigate()', () => {
    render(
      <RouterRoot manifest={mockManifest} initialPath="/">
        <TestNavButton to="/users/gemini" />
      </RouterRoot>,
    );

    const button = screen.getByTestId('nav-button');
    fireEvent.click(button);

    expect(screen.getByTestId('profile-page').textContent).toBe('User: gemini');
  });

  it('renders not-found component when no route matches', () => {
    render(
      <RouterRoot
        manifest={mockManifest}
        initialPath="/non-existent-route"
        notFoundComponent={TestNotFound}
      />,
    );

    expect(screen.getByTestId('not-found-view').textContent).toBe('404 Custom Not Found');
  });

  it('handles redirect envelope during navigation', () => {
    allowExpectedError(/The above error occurred in|RouteErrorBoundary|redirect/);
    const manifestWithRedirect: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/legacy-path') {
          return {
            id: 'legacy',
            pattern: '^/legacy-path$',
            params: {} as Record<string, string>,
            component: ComponentThrowingRedirect,
          };
        }
        return mockManifest.match(pathname);
      },
    };

    render(<RouterRoot manifest={manifestWithRedirect} initialPath="/legacy-path" />);

    expect(screen.getByTestId('profile-page').textContent).toBe('User: redirected-user');
  });

  it('handles notFound envelope thrown inside component', () => {
    allowExpectedError(/The above error occurred in|RouteErrorBoundary|notFound/);
    const manifestWithNotFound: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/missing-item') {
          return {
            id: 'missing',
            pattern: '^/missing-item$',
            params: {} as Record<string, string>,
            component: ComponentThrowingNotFound,
          };
        }
        return null;
      },
    };

    render(
      <RouterRoot
        manifest={manifestWithNotFound}
        initialPath="/missing-item"
        notFoundComponent={TestNotFound}
      />,
    );

    expect(screen.getByTestId('not-found-view')).not.toBeNull();
  });

  it('passes params prop to route component and synchronizes document.title from createHead', async () => {
    const headDef = createHead(({ params }) => ({
      title: `Article #${params.postId}`,
    }));

    const manifestWithHead: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        const m = pathname.match(/^\/posts\/([^/]+)$/);
        if (m?.[1]) {
          return {
            id: 'post',
            pattern: '^/posts/([^/]+)$',
            params: { postId: m[1] },
            component: PropsBasedPostPage,
            head: headDef,
          };
        }
        return null;
      },
    };

    render(<RouterRoot manifest={manifestWithHead} initialPath="/posts/777" />);

    expect(screen.getByTestId('props-post-page').textContent).toBe('Post ID from props: 777');
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.title).toBe('Article #777');
  });

  it('renders route loading component and sets isNavigating=true while suspended during navigation', async () => {
    let resolveSuspense!: () => void;
    activeSuspensePromise = new Promise<string>((resolve) => {
      resolveSuspense = () => resolve('Loaded Data');
    });

    const manifestWithLoading: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <div data-testid="home">Home</div>,
          };
        }
        if (pathname === '/slow') {
          return {
            id: 'slow',
            pattern: '^/slow$',
            params: {},
            component: SlowPage,
            loading: CustomLoading,
          };
        }
        return null;
      },
    };

    render(
      <RouterRoot manifest={manifestWithLoading} initialPath="/">
        <TestNavButton to="/slow" />
      </RouterRoot>,
    );

    expect(screen.getByTestId('nav-button').textContent).toBe('Go');
    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
    });

    expect(screen.getByTestId('custom-loading').textContent).toBe('Loading route...');
    expect(screen.getByTestId('nav-button').textContent).toBe('Navigating...');

    await act(async () => {
      resolveSuspense();
      await activeSuspensePromise;
    });

    expect(screen.getByTestId('slow-page').textContent).toBe('Loaded Data');
    expect(screen.getByTestId('nav-button').textContent).toBe('Go');
    activeSuspensePromise = null;
  });

  it('preserves shared RootLayout instance and internal state without remounting across CSR navigations', async () => {
    persistentMountCount = 0;
    persistentUnmountCount = 0;

    const persistentManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/?$',
            params: {},
            component: PersistentHomePage,
            layout: PersistentRootLayout,
            chunks: ['PersistentRootLayout', 'HomePage'],
            layoutChunks: ['PersistentRootLayout'],
          };
        }
        if (pathname === '/cart') {
          return {
            id: 'cart',
            pattern: '^/cart/?$',
            params: {},
            component: PersistentCartPage,
            layout: PersistentRootLayout,
            chunks: ['PersistentRootLayout', 'CartPage'],
            layoutChunks: ['PersistentRootLayout'],
          };
        }
        return null;
      },
    };

    loadedChunks.clear();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    render(<RouterRoot manifest={persistentManifest} initialPath="/" />);

    expect(screen.getByTestId('home-view')).not.toBeNull();
    expect(persistentMountCount).toBe(1);
    expect(persistentUnmountCount).toBe(0);

    fireEvent.click(screen.getByTestId('layout-inc'));
    expect(screen.getByTestId('layout-inc').textContent).toBe('clicks:1');

    await act(async () => {
      fireEvent.click(screen.getByTestId('go-cart'));
    });

    expect(screen.getByTestId('cart-view')).not.toBeNull();
    expect(persistentMountCount).toBe(1);
    expect(persistentUnmountCount).toBe(0);
    expect(screen.getByTestId('layout-inc').textContent).toBe('clicks:1');

    const debugBodies = fetchSpy.mock.calls
      .filter((call) => call[0] === '/_reknew/debug')
      .map((call) => JSON.parse((call[1]?.body as string) ?? '{}'));
    const csrEvent = debugBodies.find((ev) => ev.type === 'CSR' && ev.path === '/cart');
    expect(csrEvent).toBeDefined();
    const reportedChunkNames = (csrEvent.chunks ?? []).flatMap((g: { names: string[] }) => g.names);
    expect(reportedChunkNames).toContain('CartPage');
    expect(reportedChunkNames).not.toContain('PersistentRootLayout');

    fetchSpy.mockRestore();
  });

  it('composes nested layouts from outermost to innermost while keeping shared layouts mounted', async () => {
    nestedOuterMounts = 0;
    nestedInnerMounts = 0;

    const nestedManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/dashboard/overview') {
          return {
            id: 'overview',
            pattern: '^/dashboard/overview/?$',
            params: {},
            component: NestedOverviewPage,
            layouts: [NestedOuterLayout, NestedDashboardLayout],
          };
        }
        if (pathname === '/dashboard/settings') {
          return {
            id: 'settings',
            pattern: '^/dashboard/settings/?$',
            params: {},
            component: NestedSettingsPage,
            layouts: [NestedOuterLayout, NestedDashboardLayout],
          };
        }
        return null;
      },
    };

    render(<RouterRoot manifest={nestedManifest} initialPath="/dashboard/overview" />);

    expect(screen.getByTestId('outer-layout')).not.toBeNull();
    expect(screen.getByTestId('dashboard-layout')).not.toBeNull();
    expect(screen.getByTestId('overview-page')).not.toBeNull();
    expect(nestedOuterMounts).toBe(1);
    expect(nestedInnerMounts).toBe(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId('go-settings'));
    });

    expect(screen.getByTestId('settings-page')).not.toBeNull();
    expect(nestedOuterMounts).toBe(1);
    expect(nestedInnerMounts).toBe(1);
  });

  it('throws async redirect envelope resolved via DataCache during CSR navigation and redirects automatically', async () => {
    allowExpectedError(/The above error occurred in|RouteErrorBoundary|redirect|notFound/);
    let resolveFetch!: (val: { status: number; data: unknown }) => void;
    const cache = createDataCache({
      fetcher: () =>
        new Promise<{ status: number; data: unknown }>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    const csrManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <TestNavButton to="/protected" />,
          };
        }
        if (pathname === '/protected') {
          return {
            id: 'protected',
            pattern: '^/protected$',
            params: {},
            component: CsrRedirectPage,
          };
        }
        return mockManifest.match(pathname);
      },
    };

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={csrManifest} initialPath="/" />
      </DataCacheProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
    });

    await act(async () => {
      resolveFetch({
        status: 200,
        data: { $type: 'redirect', location: '/users/redirected-user', status: 302 },
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('profile-page').textContent).toBe('User: redirected-user');
    expect(screen.queryByTestId('csr-redirect-page')).toBeNull();
  });

  it('throws async notFound envelope resolved via DataCache during CSR navigation and renders NotFound UI', async () => {
    allowExpectedError(/The above error occurred in|RouteErrorBoundary|redirect|notFound/);
    let resolveFetch!: (val: { status: number; data: unknown }) => void;
    const cache = createDataCache({
      fetcher: () =>
        new Promise<{ status: number; data: unknown }>((resolve) => {
          resolveFetch = resolve;
        }),
    });

    const csrManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <TestNavButton to="/missing-article" />,
          };
        }
        if (pathname === '/missing-article') {
          return {
            id: 'missing-article',
            pattern: '^/missing-article$',
            params: {},
            component: CsrNotFoundPage,
          };
        }
        return null;
      },
    };

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={csrManifest} initialPath="/" notFoundComponent={TestNotFound} />
      </DataCacheProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
    });

    await act(async () => {
      resolveFetch({
        status: 200,
        data: { $type: 'notFound' },
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId('not-found-view').textContent).toBe('404 Custom Not Found');
    expect(screen.queryByTestId('csr-notfound-page')).toBeNull();
  });

  it('throws pre-resolved notFound envelope already stored in DataCache without rendering page body', async () => {
    allowExpectedError(/The above error occurred in|RouteErrorBoundary|redirect|notFound/);
    const cache = createDataCache();
    cache.setData(csrNotFoundLoaderProxy, {}, { $type: 'notFound' });

    const csrManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <TestNavButton to="/missing-article" />,
          };
        }
        if (pathname === '/missing-article') {
          return {
            id: 'missing-article',
            pattern: '^/missing-article$',
            params: {},
            component: CsrNotFoundPage,
          };
        }
        return null;
      },
    };

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={csrManifest} initialPath="/" notFoundComponent={TestNotFound} />
      </DataCacheProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
    });

    expect(screen.getByTestId('not-found-view').textContent).toBe('404 Custom Not Found');
    expect(screen.queryByTestId('csr-notfound-page')).toBeNull();
  });

  it('updates popstate layout chunk filtering, CSR telemetry, and hoisted keys while preserving shared layout mounts', async () => {
    persistentMountCount = 0;
    persistentUnmountCount = 0;
    loadedChunks.clear();
    const cache = createDataCache();

    const popstateManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/?$',
            params: {},
            component: PersistentHomePage,
            layout: PersistentRootLayout,
            chunks: ['PersistentRootLayout', 'HomePage'],
            layoutChunks: ['PersistentRootLayout'],
            loaders: [homeLoaderProxy as unknown as AnyServerLoader],
          };
        }
        if (pathname === '/cart') {
          return {
            id: 'cart',
            pattern: '^/cart/?$',
            params: {},
            component: PersistentCartPage,
            layout: PersistentRootLayout,
            chunks: ['PersistentRootLayout', 'CartPage'],
            layoutChunks: ['PersistentRootLayout'],
            loaders: [cartLoaderProxy as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 204 }));

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={popstateManifest} initialPath="/" />
      </DataCacheProvider>,
    );

    expect(screen.getByTestId('home-view')).not.toBeNull();
    expect(persistentMountCount).toBe(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId('go-cart'));
    });

    expect(screen.getByTestId('cart-view')).not.toBeNull();
    expect(persistentMountCount).toBe(1);
    expect(persistentUnmountCount).toBe(0);

    fetchSpy.mockClear();

    await act(async () => {
      window.history.replaceState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(screen.getByTestId('home-view')).not.toBeNull();
    expect(persistentMountCount).toBe(1);
    expect(persistentUnmountCount).toBe(0);

    const debugBodies = fetchSpy.mock.calls
      .filter((call) => call[0] === '/_reknew/debug')
      .map((call) => JSON.parse((call[1]?.body as string) ?? '{}'));
    const csrBackEvent = debugBodies.find((ev) => ev.type === 'CSR' && ev.path === '/');
    expect(csrBackEvent).toBeDefined();
    const reportedChunks = (csrBackEvent.chunks ?? []).flatMap((g: { names: string[] }) => g.names);
    expect(reportedChunks).toContain('HomePage');
    expect(reportedChunks).not.toContain('PersistentRootLayout');

    expect(cache.isHoistedKey?.(cache.getMemoizedKey('homeLoader', {}))).toBe(true);
    expect(cache.isHoistedKey?.(cache.getMemoizedKey('cartLoader', {}))).toBe(false);

    fetchSpy.mockRestore();
  });

  it('catches layout redirects and errors in outer boundary and recovers cleanly on subsequent navigation', async () => {
    allowExpectedError(/The above error occurred in|RouteErrorBoundary|Layout boom|redirect/);

    const layoutManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/guarded-layout') {
          return {
            id: 'guarded',
            pattern: '^/guarded-layout$',
            params: {},
            component: () => <div>Inner</div>,
            layout: LayoutThrowingRedirect,
          };
        }
        if (pathname === '/broken-layout') {
          return {
            id: 'broken',
            pattern: '^/broken-layout$',
            params: {},
            component: () => <div>Inner</div>,
            layout: LayoutThrowingError,
          };
        }
        return mockManifest.match(pathname);
      },
    };

    const { unmount } = render(
      <RouterRoot manifest={layoutManifest} initialPath="/guarded-layout" />,
    );
    expect(screen.getByTestId('profile-page').textContent).toBe('User: redirected-user');
    unmount();

    render(
      <RouterRoot
        manifest={layoutManifest}
        initialPath="/broken-layout"
        errorComponent={CustomErrorFallback}
      >
        <TestNavButton to="/" />
      </RouterRoot>,
    );

    expect(screen.getByTestId('custom-error').textContent).toContain('Error: Layout boom');

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
    });

    expect(screen.getByTestId('home-page').textContent).toBe('Home Page');
  });

  it('subscribes to async head.loader updates and updates document.title once resolved during CSR navigation', async () => {
    let resolveHeadFetch!: (val: { status: number; data: { title: string } }) => void;
    const cache = createDataCache({
      fetcher: () =>
        new Promise<{ status: number; data: { title: string } }>((resolve) => {
          resolveHeadFetch = resolve;
        }),
    });

    const headDef = createHead(
      asyncHeadLoaderProxy as unknown as ServerLoader<{ postId: string }, { title: string }>,
      ({ params }) => ({ postId: params.postId }),
      ({ data }) => ({
        title: `${data.title} | Reknew`,
      }),
    );

    const asyncHeadManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {} as Record<string, string>,
            component: () => <TestNavButton to="/async-posts/99" />,
          };
        }
        const m = pathname.match(/^\/async-posts\/([^/]+)$/);
        if (m?.[1]) {
          return {
            id: 'async-post',
            pattern: '^/async-posts/([^/]+)$',
            params: { postId: m[1] },
            component: AsyncHeadPostPage,
            head: headDef,
          };
        }
        return null;
      },
    };

    document.title = 'Initial Title';

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={asyncHeadManifest} initialPath="/" />
      </DataCacheProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
    });

    expect(document.title).toBe('Initial Title');

    await act(async () => {
      resolveHeadFetch({
        status: 200,
        data: { title: 'Streaming Architecture' },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('async-head-page').textContent).toBe('Streaming Architecture');
    expect(document.title).toBe('Streaming Architecture | Reknew');
  });

  it('does not persist Control Envelope returned by fetcher so prefetch and revisit re-fetch cleanly', async () => {
    allowExpectedError(/The above error occurred in|RouteErrorBoundary|redirect|notFound/);
    let attempt = 0;
    const gatedLoader = __createLoaderProxy<Record<string, never>, { secret: string }>(
      'gatedLoader',
      { scope: 'private', staleTime: 60_000 },
    );

    const fetcher = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          status: 200,
          data: { $type: 'redirect', location: '/login', status: 302 },
        };
      }
      return {
        status: 200,
        data: { secret: 'unlocked' },
      };
    });

    const cache = createDataCache({ fetcher });

    await cache.prefetch(gatedLoader, {});
    expect(cache.getSnapshot(cache.getMemoizedKey(gatedLoader.id, {})).status).toBe('pending');
    expect(fetcher).toHaveBeenCalledTimes(1);

    attempt = 0;

    const gatedManifest: RouteManifest = {
      routes: [],
      match: (pathname: string) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <TestNavButton to="/gated" />,
          };
        }
        if (pathname === '/gated') {
          return {
            id: 'gated',
            pattern: '^/gated$',
            params: {},
            component: () => <GatedSecretPage loader={gatedLoader} />,
          };
        }
        if (pathname === '/login') {
          return {
            id: 'login',
            pattern: '^/login$',
            params: {},
            component: GatedLoginPage,
          };
        }
        return null;
      },
    };

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={gatedManifest} initialPath="/" />
      </DataCacheProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('login-page').textContent).toBe('Login Required');
    expect(cache.getSnapshot(cache.getMemoizedKey(gatedLoader.id, {})).status).toBe('pending');

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      fireEvent.click(screen.getByTestId('nav-button'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId('gated-secret').textContent).toBe('unlocked');
  });

  it('recovers inner boundary on query change, keeps layouts mounted on page notFound, clears isNavigating on error, reloads on popstate skew, and fetches route-only head.loader', async () => {
    allowExpectedError(
      /The above error occurred in|RouteErrorBoundary|redirect|notFound|Query boom/,
    );
    queryLayoutMountCount = 0;

    const headOnlyLoader = __createLoaderProxy<Record<string, never>, { title: string }>(
      'routeHeadOnlyLoader',
      {
        scope: 'public',
        staleTime: 60_000,
        gcTime: 300_000,
        revalidateOnFocus: true,
      },
    );

    const cache = createDataCache({
      fetcher: async (loaderId) => {
        if (loaderId === 'routeHeadOnlyLoader') {
          return {
            status: 200,
            data: { title: 'Head Only Title' },
          };
        }
        return { status: 200, data: {} };
      },
    });

    const navStatusHolder: { isNavigating: boolean } = { isNavigating: false };

    const queryManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <TestNavButton to="/search?q=bad" />,
            layout: PersistentQueryLayout,
          };
        }
        if (pathname === '/search') {
          return {
            id: 'search',
            pattern: '^/search$',
            params: {},
            component: (props) => (
              <>
                <RouterNavStatusProbe holder={navStatusHolder} />
                <SearchQueryPage searchParams={props.searchParams} />
              </>
            ),
            layout: PersistentQueryLayout,
          };
        }
        if (pathname === '/head-only') {
          return {
            id: 'head-only',
            pattern: '^/head-only$',
            params: {},
            component: HeadOnlyRoutePage,
            head: createHead(headOnlyLoader, ({ data }) => ({
              title: data.title,
            })),
          };
        }
        return null;
      },
    };

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot manifest={queryManifest} initialPath="/" notFoundComponent={TestNotFound}>
          <RouterNavStatusProbe holder={navStatusHolder} />
          <TestNavButton to="/search?q=good" />
        </RouterRoot>
      </DataCacheProvider>,
    );

    await act(async () => {
      const buttons = screen.getAllByTestId('nav-button');
      if (buttons[1]) {
        fireEvent.click(buttons[1]);
      }
    });

    expect(screen.getByText(/Query boom/)).not.toBeNull();
    expect(navStatusHolder.isNavigating).toBe(false);

    await act(async () => {
      const buttons = screen.getAllByTestId('nav-button');
      if (buttons[0]) {
        fireEvent.click(buttons[0]);
      }
    });

    expect(screen.getByTestId('search-ok').textContent).toBe('OK:good');
    expect(queryLayoutMountCount).toBe(1);

    await act(async () => {
      window.history.pushState(null, '', '/search?q=missing');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(screen.getByTestId('not-found-view').textContent).toBe('404 Custom Not Found');
    expect(screen.getByTestId('persistent-query-layout')).not.toBeNull();
    expect(queryLayoutMountCount).toBe(1);
    expect(navStatusHolder.isNavigating).toBe(false);

    await act(async () => {
      window.history.pushState(null, '', '/head-only');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.title).toBe('Head Only Title');

    const originalLocation = window.location;
    const reloadSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      value: {
        ...originalLocation,
        pathname: '/',
        search: '',
        reload: reloadSpy,
      },
      configurable: true,
    });
    setReloadRequired(true);
    try {
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      setReloadRequired(false);
      Object.defineProperty(window, 'location', {
        value: originalLocation,
        configurable: true,
      });
    }
  });

  it('initializes pathname and searchParams from initialPath including query string', () => {
    const queryManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/search') {
          return {
            id: 'search-initial',
            pattern: '^/search$',
            params: {},
            component: InitialQueryProbe,
          };
        }
        return null;
      },
    };

    const { getByTestId } = render(
      <RouterRoot manifest={queryManifest} initialPath="/search?q=hello" />,
    );
    expect(getByTestId('initial-query-probe').textContent).toBe('/search:hello');
  });

  it('clears DataCache error entries on error.tsx reset() so retry recovers cleanly', async () => {
    let shouldFail = true;
    const errorRecoveryLoader = __createLoaderProxy<Record<string, never>, { status: string }>(
      'errorRecoveryLoader',
      { scope: 'public', staleTime: 60_000, gcTime: 60_000 },
    );
    const cache = createDataCache({
      fetcher: async () => {
        if (shouldFail) {
          return { status: 500 };
        }
        return { status: 200, data: { status: 'recovered' } };
      },
    });

    const recoveryManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/recover') {
          return {
            id: 'recover-route',
            pattern: '^/recover$',
            params: {},
            component: () => <ErrorRecoveryPage loader={errorRecoveryLoader} />,
          };
        }
        return null;
      },
    };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await act(async () => {
        render(
          <DataCacheProvider cache={cache}>
            <RouterRoot
              manifest={recoveryManifest}
              initialPath="/recover"
              errorComponent={({ reset }) => (
                <button type="button" data-testid="retry-reset-btn" onClick={reset}>
                  Retry
                </button>
              )}
            />
          </DataCacheProvider>,
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('retry-reset-btn')).toBeDefined();
      });

      shouldFail = false;
      await act(async () => {
        fireEvent.click(screen.getByTestId('retry-reset-btn'));
      });

      await waitFor(() => {
        expect(screen.getByTestId('recovered-value').textContent).toBe('recovered');
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('recovers from streamed __REKNEW_PUSH__ error envelope when error.tsx reset() is clicked', async () => {
    const streamedErrorLoader = __createLoaderProxy<Record<string, never>, { status: string }>(
      'streamedErrorLoader',
      { scope: 'private', staleTime: 60_000, gcTime: 60_000 },
    );
    const cache = createDataCache({
      fetcher: async () => ({ status: 200, data: { status: 'recovered-from-stream' } }),
    });
    ingestInitialCache(cache, document, window);
    window.__REKNEW_PUSH__?.('streamedErrorLoader:{}', {
      data: { $type: 'error', message: 'Transient error' },
      scope: 'private',
    });

    const recoveryManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/stream-recover') {
          return {
            id: 'stream-recover-route',
            pattern: '^/stream-recover$',
            params: {},
            component: () => <ErrorRecoveryPage loader={streamedErrorLoader} />,
          };
        }
        return null;
      },
    };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await act(async () => {
        render(
          <DataCacheProvider cache={cache}>
            <RouterRoot
              manifest={recoveryManifest}
              initialPath="/stream-recover"
              errorComponent={({ reset }) => (
                <button type="button" data-testid="stream-retry-btn" onClick={reset}>
                  Retry
                </button>
              )}
            />
          </DataCacheProvider>,
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('stream-retry-btn')).toBeDefined();
      });

      await act(async () => {
        fireEvent.click(screen.getByTestId('stream-retry-btn'));
      });

      await waitFor(() => {
        expect(screen.getByTestId('recovered-value').textContent).toBe('recovered-from-stream');
      });
    } finally {
      errorSpy.mockRestore();
      Reflect.deleteProperty(window, '__REKNEW_PUSH__');
      Reflect.deleteProperty(window, '__REKNEW_Q__');
    }
  });
});

function ErrorRecoveryPage({
  loader,
}: {
  loader: ReturnType<typeof __createLoaderProxy<Record<string, never>, { status: string }>>;
}) {
  const data = loader.read({});
  return <div data-testid="recovered-value">{data.status}</div>;
}

describe('Router navigation, lazy head, and URL edge cases', () => {
  afterEach(() => {
    cleanup();
    document.title = '';
  });

  it('syncs document.title after lazy route resolution exposes matched.head', async () => {
    let headReady = false;
    const LazyPage = React.lazy(async () => {
      await new Promise((r) => setTimeout(r, 15));
      headReady = true;
      return {
        default: function ResolvedLazyView() {
          return <div data-testid="lazy-head-ready">Ready</div>;
        },
      };
    });

    const lazyManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/lazy-head') {
          return {
            id: 'lazy-head',
            pattern: '^/lazy-head$',
            params: {},
            component: LazyPage,
            get head() {
              return headReady ? createHead(() => ({ title: 'Lazy Resolved Title' })) : undefined;
            },
          };
        }
        return null;
      },
    };

    await act(async () => {
      render(
        <DataCacheProvider>
          <RouterRoot manifest={lazyManifest} initialPath="/lazy-head" />
        </DataCacheProvider>,
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId('lazy-head-ready').textContent).toBe('Ready');
      expect(document.title).toBe('Lazy Resolved Title');
    });
  });

  it('delegates external URLs and same-page hash links to browser without pushState errors and resolves relative paths', async () => {
    const holder: { navigate?: (to: string) => void } = {};

    const navManifest: RouteManifest = {
      routes: [],
      match: (pathname) => ({
        id: pathname,
        pattern: pathname,
        params: {},
        component: () => <RelativeNavProbe holder={holder} />,
      }),
    };

    const { Link } = await import('../../packages/reknew/src/runtime/react/router');
    render(
      <DataCacheProvider>
        <RouterRoot manifest={navManifest} initialPath="/docs/intro">
          <Link to="https://external.example/out" data-testid="external-link">
            External
          </Link>
          <Link to="#section-2" data-testid="hash-link">
            Section 2
          </Link>
        </RouterRoot>
      </DataCacheProvider>,
    );

    const extClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    screen.getByTestId('external-link').dispatchEvent(extClick);
    expect(extClick.defaultPrevented).toBe(false);

    const hashClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    screen.getByTestId('hash-link').dispatchEvent(hashClick);
    expect(hashClick.defaultPrevented).toBe(false);

    await act(async () => {
      holder.navigate?.('next');
    });
    expect(screen.getByTestId('rel-path').textContent).toBe('/docs/next');
  });

  it('does not lock isNavigating on same-route navigate or hash-only popstate', async () => {
    const holder: { navigate?: (to: string) => void; isNavigating?: boolean } = {};

    const sameManifest: RouteManifest = {
      routes: [],
      match: (pathname) =>
        pathname === '/docs'
          ? {
              id: 'docs',
              pattern: '^/docs$',
              params: {},
              component: () => <SameRouteProbe holder={holder} />,
            }
          : null,
    };

    render(
      <DataCacheProvider>
        <RouterRoot manifest={sameManifest} initialPath="/docs" />
      </DataCacheProvider>,
    );

    expect(holder.isNavigating).toBe(false);

    await act(async () => {
      holder.navigate?.('/docs#top');
    });
    expect(holder.isNavigating).toBe(false);

    await act(async () => {
      window.history.pushState(null, '', '/docs#sec2');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(holder.isNavigating).toBe(false);
  });

  it('blocks unsafe URL schemes in navigate, allows Link download/target="_top", and invokes callback ref(null) on unmount', async () => {
    const holder: { navigate?: (to: string) => void } = {};
    const assignSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign: assignSpy },
    });

    try {
      const secManifest: RouteManifest = {
        routes: [],
        match: () => ({
          id: 'sec',
          pattern: '/sec',
          params: {},
          component: () => <RelativeNavProbe holder={holder} />,
        }),
      };
      const linkRefCalls: Array<HTMLAnchorElement | null> = [];
      const linkCbRef = (node: HTMLAnchorElement | null) => {
        linkRefCalls.push(node);
      };

      const { Link } = await import('../../packages/reknew/src/runtime/react/router');
      const { unmount } = render(
        <DataCacheProvider>
          <RouterRoot manifest={secManifest} initialPath="/sec">
            <Link to="/file.pdf" download data-testid="dl-link" ref={linkCbRef}>
              Download
            </Link>
            <Link to="/top" target="_top" data-testid="top-link">
              Top
            </Link>
          </RouterRoot>
        </DataCacheProvider>,
      );

      holder.navigate?.('javascript:alert(1)');
      expect(assignSpy).not.toHaveBeenCalled();

      const dlClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      screen.getByTestId('dl-link').dispatchEvent(dlClick);
      expect(dlClick.defaultPrevented).toBe(false);

      const topClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      screen.getByTestId('top-link').dispatchEvent(topClick);
      expect(topClick.defaultPrevented).toBe(false);

      unmount();
      expect(linkRefCalls[0]).not.toBeNull();
      expect(linkRefCalls[linkRefCalls.length - 1]).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('syncs meta and link tags on CSR navigation without duplicating SSR tags and cleans up previous CSR tags', async () => {
    const ssrMeta = document.createElement('meta');
    ssrMeta.setAttribute('name', 'description');
    ssrMeta.setAttribute('content', 'SSR');
    const ssrCanonical = document.createElement('link');
    ssrCanonical.setAttribute('rel', 'canonical');
    ssrCanonical.setAttribute('href', 'https://example.com/');
    document.head.appendChild(ssrMeta);
    document.head.appendChild(ssrCanonical);

    window.history.replaceState(null, '', '/');

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'home',
          pattern: '^/$',
          component: () => <div>Home</div>,
          loaders: [],
        },
        {
          id: 'next',
          pattern: '^/next$',
          component: () => <div>Next</div>,
          loaders: [],
          head: createHead(() => ({
            title: 'Next',
            meta: [{ name: 'description', content: 'Next Desc' }],
            links: [{ rel: 'canonical', href: 'https://example.com/next' }],
          })),
        },
        {
          id: 'third',
          pattern: '^/third$',
          component: () => <div>Third</div>,
          loaders: [],
          head: createHead(() => ({
            title: 'Third',
            meta: [{ property: 'og:title', content: 'Third OG' }],
          })),
        },
      ],
      match(pathname: string) {
        for (const r of this.routes) {
          if (new RegExp(r.pattern).test(pathname)) {
            return { ...r, params: {} };
          }
        }
        return null;
      },
    };

    try {
      const cache = createDataCache();
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/" />
        </DataCacheProvider>,
      );

      expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1);

      act(() => {
        window.history.pushState(null, '', '/next');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await waitFor(() => {
        expect(document.title).toBe('Next');
      });

      const descMetas = document.head.querySelectorAll('meta[name="description"]');
      expect(descMetas).toHaveLength(1);
      expect(descMetas[0]?.getAttribute('content')).toBe('Next Desc');

      const canonicals = document.head.querySelectorAll('link[rel="canonical"]');
      expect(canonicals).toHaveLength(1);
      expect(canonicals[0]?.getAttribute('href')).toBe('https://example.com/next');

      act(() => {
        window.history.pushState(null, '', '/third');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await waitFor(() => {
        expect(document.title).toBe('Third');
      });

      expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(0);
      expect(document.head.querySelectorAll('link[rel="canonical"]')).toHaveLength(0);
      const ogMetas = document.head.querySelectorAll('meta[property="og:title"]');
      expect(ogMetas).toHaveLength(1);
      expect(ogMetas[0]?.getAttribute('content')).toBe('Third OG');
    } finally {
      ssrMeta.remove();
      ssrCanonical.remove();
      for (const el of document.head.querySelectorAll('[data-reknew-head="1"]')) {
        el.remove();
      }
    }
  });

  it('preserves multiple og:image meta tags declared on the same route', async () => {
    const cache = createDataCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <TestNavButton to="/gallery" />,
          };
        }
        if (pathname === '/gallery') {
          return {
            id: 'gallery',
            pattern: '^/gallery$',
            params: {},
            component: () => <div data-testid="gallery-page">Gallery</div>,
            head: createHead(() => ({
              title: 'Gallery',
              meta: [
                { property: 'og:image', content: 'https://example.com/1.png' },
                { property: 'og:image', content: 'https://example.com/2.png' },
              ],
            })),
          };
        }
        return null;
      },
    };

    try {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/" />
        </DataCacheProvider>,
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('nav-button'));
      });

      const ogImages = Array.from(document.head.querySelectorAll('meta[property="og:image"]')).map(
        (el) => el.getAttribute('content'),
      );
      expect(ogImages).toEqual(['https://example.com/1.png', 'https://example.com/2.png']);
    } finally {
      for (const el of document.head.querySelectorAll('[data-reknew-head="1"]')) {
        el.remove();
      }
    }
  });

  it('clears managed head tags when navigating via CSR to a route without head', async () => {
    const cache = createDataCache();
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <TestNavButton to="/with-head" />,
          };
        }
        if (pathname === '/with-head') {
          return {
            id: 'with-head',
            pattern: '^/with-head$',
            params: {},
            component: () => <TestNavButton to="/headless" />,
            head: createHead(() => ({
              title: 'With Head',
              meta: [{ name: 'description', content: 'Has head metadata' }],
              links: [{ rel: 'canonical', href: 'https://example.com/with-head' }],
            })),
          };
        }
        if (pathname === '/headless') {
          return {
            id: 'headless',
            pattern: '^/headless$',
            params: {},
            component: () => <div data-testid="headless-page">Headless</div>,
          };
        }
        return null;
      },
    };

    try {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/" />
        </DataCacheProvider>,
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('nav-button'));
      });

      expect(document.head.querySelectorAll('[data-reknew-head="1"]')).toHaveLength(2);

      await act(async () => {
        fireEvent.click(screen.getByTestId('nav-button'));
      });

      expect(screen.getByTestId('headless-page').textContent).toBe('Headless');
      expect(document.head.querySelectorAll('[data-reknew-head="1"]')).toHaveLength(0);
    } finally {
      for (const el of document.head.querySelectorAll('[data-reknew-head="1"]')) {
        el.remove();
      }
    }
  });

  it('resets scroll position via window.scrollTo(0, 0) on CSR navigation and skips on same-route navigation', async () => {
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const cache = createDataCache({
      fetcher: async () => ({ status: 200, data: {} }),
    });
    const holder: { navigate?: (to: string) => void } = {};
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        if (pathname === '/users/gemini') {
          return {
            id: 'user-detail',
            pattern: '^/users/gemini$',
            params: {},
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        return null;
      },
    };

    try {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot manifest={manifest} initialPath="/" />
        </DataCacheProvider>,
      );

      await act(async () => {
        holder.navigate?.('/users/gemini');
      });

      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
      scrollToSpy.mockClear();

      await act(async () => {
        holder.navigate?.('/users/gemini');
      });

      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      scrollToSpy.mockRestore();
    }
  });

  it('releases suspendOnMissing and clears __REKNEW_SHELL__ when CSR navigate starts', async () => {
    const nextLoader = __createLoaderProxy<Record<string, never>, { ok: boolean }>(
      'nextShellLoader',
      {
        scope: 'public',
        staleTime: 60_000,
      },
    );
    const fetcher = vi.fn().mockResolvedValue({ status: 200, data: { ok: true } });
    const cache = createDataCache({ fetcher, suspendOnMissing: true });
    window.__REKNEW_SHELL__ = true;

    const holder: { navigate?: (to: string) => void } = {};
    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/') {
          return {
            id: 'root',
            pattern: '/',
            path: '/',
            params: {},
            loaders: [],
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        if (pathname === '/next') {
          return {
            id: 'next',
            pattern: '/next',
            path: '/next',
            params: {},
            loaders: [nextLoader] as unknown as NonNullable<
              ReturnType<RouteManifest['match']>
            >['loaders'],
            component: () => <div data-testid="next-shell-page">Next</div>,
          };
        }
        return null;
      },
    };

    try {
      render(
        <DataCacheProvider cache={cache}>
          <RouterRoot initialPath="/" manifest={manifest} />
        </DataCacheProvider>,
      );

      await act(async () => {
        holder.navigate?.('/next');
      });

      expect(window.__REKNEW_SHELL__).toBe(false);
      const data = await cache.fetch(nextLoader, {});
      expect(data).toEqual({ ok: true });
      expect(fetcher).toHaveBeenCalledWith('nextShellLoader', {}, expect.anything());
    } finally {
      window.__REKNEW_SHELL__ = false;
    }
  });

  it('restores initial document.title when navigating to a route without head', async () => {
    const prevTitle = document.title;
    document.title = 'Reknew App';
    const holder: { navigate?: (to: string) => void } = {};
    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '/',
            params: {},
            loaders: [],
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        if (pathname === '/post-1') {
          return {
            id: 'post-1',
            pattern: '/post-1',
            params: {},
            loaders: [],
            head: createHead(() => ({ title: 'Post 1' })),
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        if (pathname === '/headless') {
          return {
            id: 'headless',
            pattern: '/headless',
            params: {},
            loaders: [],
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        return null;
      },
    };

    try {
      render(<RouterRoot initialPath="/" manifest={manifest} />);
      expect(document.title).toBe('Reknew App');

      await act(async () => {
        holder.navigate?.('/post-1');
      });
      expect(document.title).toBe('Post 1');

      await act(async () => {
        holder.navigate?.('/headless');
      });
      expect(document.title).toBe('Reknew App');
    } finally {
      document.title = prevTitle;
    }
  });

  it('scrolls #hash target into view after async route commit', async () => {
    const scrollIntoViewMock = vi.fn();
    let resolveLazy!: (mod: { default: () => ReactNode }) => void;
    const LazyDocsPage = lazy(
      () =>
        new Promise<{ default: () => ReactNode }>((resolve) => {
          resolveLazy = resolve;
        }),
    );

    const holder: { navigate?: (to: string) => void } = {};
    const manifest: RouteManifest = {
      routes: [],
      match(pathname: string) {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '/',
            params: {},
            loaders: [],
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        if (pathname === '/docs') {
          return {
            id: 'docs',
            pattern: '/docs',
            params: {},
            loaders: [],
            component: LazyDocsPage,
          };
        }
        return null;
      },
    };

    render(<RouterRoot initialPath="/" manifest={manifest} />);

    await act(async () => {
      holder.navigate?.('/docs#sec-2');
    });
    expect(scrollIntoViewMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveLazy({
        default: () => (
          <section
            id="sec-2"
            ref={(el) => {
              if (el) {
                el.scrollIntoView = scrollIntoViewMock;
              }
            }}
          >
            Section 2
          </section>
        ),
      });
    });

    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
  });

  it('renders lazy rootLayout and lazy notFound inside Suspense on unmatched path without crashing', async () => {
    const LazyRootLayout = lazy(async () => ({
      default: ({ children }: { children: ReactNode }) => (
        <div data-testid="lazy-root-layout">{children}</div>
      ),
    }));
    const LazyNotFound = lazy(async () => ({
      default: () => <div data-testid="lazy-not-found">Lazy 404</div>,
    }));

    const manifest: RouteManifest = {
      routes: [],
      rootLayout: LazyRootLayout,
      notFound: LazyNotFound,
      match: () => null,
    };

    render(<RouterRoot initialPath="/missing-lazy" manifest={manifest} />);

    await waitFor(() => {
      expect(screen.getByTestId('lazy-root-layout')).toBeTruthy();
      expect(screen.getByTestId('lazy-not-found').textContent).toBe('Lazy 404');
    });
  });

  it('renders lazy errorComponent inside Suspense when a route component throws', async () => {
    const LazyErrorComp = lazy(async () => ({
      default: ({ error }: { error: unknown }) => (
        <div data-testid="lazy-error">Caught: {(error as Error).message}</div>
      ),
    }));

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'boom',
          pattern: '/boom',
          component: LazyBoundaryThrowingPage,
          loaders: [],
          error: LazyErrorComp,
        },
      ],
      match: (p) =>
        p === '/boom'
          ? {
              id: 'boom',
              pattern: '/boom',
              params: {},
              component: LazyBoundaryThrowingPage,
              loaders: [],
              error: LazyErrorComp,
            }
          : null,
    };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<RouterRoot initialPath="/boom" manifest={manifest} />);

      await waitFor(() => {
        expect(screen.getByTestId('lazy-error').textContent).toBe('Caught: Lazy boundary boom');
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('hydrates matched route directly in route not-found mode when initialNotFound is true without refetching and resets on navigation', async () => {
    const fetcher = vi.fn().mockResolvedValue({ status: 200, data: { title: 'Post' } });
    const cache = createDataCache({ fetcher });

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'home',
          pattern: '/',
          component: Matched404HomePage,
          loaders: [],
        },
        {
          id: 'post',
          pattern: '/posts/:postId',
          component: Matched404PostPage,
          layouts: [Matched404PostLayout],
          notFound: Matched404PostNotFound,
          loaders: [matched404ArticleLoader as unknown as AnyServerLoader],
        },
      ],
      match: (p) => {
        if (p === '/') {
          return {
            id: 'home',
            pattern: '/',
            params: {} as Record<string, string>,
            component: Matched404HomePage,
            loaders: [],
          };
        }
        if (p === '/posts/999') {
          return {
            id: 'post',
            pattern: '/posts/:postId',
            params: { postId: '999' } as Record<string, string>,
            component: Matched404PostPage,
            layouts: [Matched404PostLayout],
            notFound: Matched404PostNotFound,
            loaders: [matched404ArticleLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    render(
      <DataCacheProvider cache={cache}>
        <RouterRoot initialPath="/posts/999" manifest={manifest} initialNotFound={true} />
      </DataCacheProvider>,
    );

    expect(fetcher).not.toHaveBeenCalled();
    expect(screen.getByTestId('matched-404-layout')).toBeTruthy();
    expect(screen.getByTestId('matched-404-view').textContent).toContain('Post 999 Not Found');

    await act(async () => {
      fireEvent.click(screen.getByTestId('nav-button'));
    });

    expect(screen.getByTestId('home-after-404').textContent).toBe('Home');
  });

  it('parses searchParams with schema defaults and updates or deletes params via setSearchParams', async () => {
    const searchManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/search') {
          return {
            id: 'search',
            pattern: '^/search$',
            params: {},
            component: SchemaSearchPage,
          };
        }
        return null;
      },
    };

    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    try {
      render(<RouterRoot initialPath="/search?q=reknew" manifest={searchManifest} />);

      expect(screen.getByTestId('parsed-search').textContent).toBe('reknew|1|latest');

      await act(async () => {
        fireEvent.click(screen.getByTestId('set-page-2'));
      });
      expect(window.location.pathname + window.location.search).toBe('/search?q=reknew&page=2');
      expect(screen.getByTestId('parsed-search').textContent).toBe('reknew|2|latest');

      await act(async () => {
        fireEvent.click(screen.getByTestId('clear-q'));
      });
      expect(window.location.pathname + window.location.search).toBe('/search?page=2');
      expect(screen.getByTestId('parsed-search').textContent).toBe('|2|latest');

      await act(async () => {
        fireEvent.click(screen.getByTestId('inc-page-replace'));
      });
      expect(window.location.pathname + window.location.search).toBe('/search?page=3');
      expect(replaceSpy).toHaveBeenCalled();
    } finally {
      replaceSpy.mockRestore();
    }
  });

  it('supports untyped URLSearchParams access and Record/URLSearchParams updates when called without schema', async () => {
    const rawManifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/raw-search') {
          return {
            id: 'raw-search',
            pattern: '^/raw-search$',
            params: {},
            component: RawSearchPage,
          };
        }
        return null;
      },
    };

    render(<RouterRoot initialPath="/raw-search?tag=react" manifest={rawManifest} />);
    expect(screen.getByTestId('raw-search-val').textContent).toBe('tag=react');

    await act(async () => {
      fireEvent.click(screen.getByTestId('raw-set-record'));
    });
    expect(window.location.pathname + window.location.search).toBe(
      '/raw-search?tag=react&view=grid',
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('raw-set-usp'));
    });
    expect(window.location.pathname + window.location.search).toBe('/raw-search?mode=compact');
  });

  it('merges hierarchical layout-to-page heads[] and updates application/ld+json scripts across CSR navigation', async () => {
    const layoutHead = createHead(() => ({
      titleTemplate: '%s | Site',
      meta: [{ name: 'theme-color', content: '#111111' }],
    }));
    const homeHead = createHead(() => ({
      title: 'Home',
      scripts: [{ type: 'application/ld+json', json: { '@type': 'WebSite' } }],
    }));
    const postsHead = createHead(() => ({
      title: 'Posts',
      scripts: [{ type: 'application/ld+json', json: { '@type': 'CollectionPage' } }],
    }));

    const headsManifest: RouteManifest = {
      routes: [
        {
          id: 'home',
          pattern: '/',
          component: HierarchicalHeadHomePage,
          head: homeHead,
          heads: [layoutHead, homeHead],
        },
        {
          id: 'posts',
          pattern: '/posts',
          component: HierarchicalHeadPostsPage,
          head: postsHead,
          heads: [layoutHead, postsHead],
        },
      ],
      match: (p) => {
        if (p === '/') {
          return {
            id: 'home',
            pattern: '/',
            params: {},
            component: HierarchicalHeadHomePage,
            head: homeHead,
            heads: [layoutHead, homeHead],
          };
        }
        if (p === '/posts') {
          return {
            id: 'posts',
            pattern: '/posts',
            params: {},
            component: HierarchicalHeadPostsPage,
            head: postsHead,
            heads: [layoutHead, postsHead],
          };
        }
        return null;
      },
    };

    render(<RouterRoot initialPath="/" manifest={headsManifest} />);

    await waitFor(() => {
      expect(document.title).toBe('Home | Site');
    });
    expect(document.head.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#111111',
    );
    expect(
      document.head.querySelector('script[type="application/ld+json"]')?.textContent,
    ).toContain('"@type":"WebSite"');

    await act(async () => {
      fireEvent.click(screen.getByTestId('to-posts-head'));
    });

    await waitFor(() => {
      expect(document.title).toBe('Posts | Site');
    });
    expect(document.head.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(
      '#111111',
    );
    const ldScripts = document.head.querySelectorAll('script[type="application/ld+json"]');
    expect(ldScripts).toHaveLength(1);
    expect(ldScripts[0]?.textContent).toContain('"@type":"CollectionPage"');
    expect(ldScripts[0]?.textContent).not.toContain('WebSite');
  });

  it('saves scroll position before navigate and restores saved coordinates on popstate', async () => {
    window.sessionStorage?.clear();
    const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const originalScrollXDesc = Object.getOwnPropertyDescriptor(window, 'scrollX');
    const originalScrollYDesc = Object.getOwnPropertyDescriptor(window, 'scrollY');
    let currentScrollY = 420;
    Object.defineProperty(window, 'scrollX', { configurable: true, get: () => 0 });
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => currentScrollY });

    const holder: { navigate?: (to: string) => void } = {};
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'home',
            pattern: '^/$',
            params: {},
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        if (pathname === '/users/gemini') {
          return {
            id: 'user-detail',
            pattern: '^/users/gemini$',
            params: {},
            component: () => <SameRouteProbe holder={holder} />,
          };
        }
        return null;
      },
    };

    try {
      render(<RouterRoot manifest={manifest} initialPath="/" />);
      const initialState = window.history.state;

      await act(async () => {
        holder.navigate?.('/users/gemini');
      });

      expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
      currentScrollY = 0;
      scrollToSpy.mockClear();

      await act(async () => {
        window.history.replaceState(initialState, '', '/');
        window.dispatchEvent(new PopStateEvent('popstate'));
      });

      await waitFor(() => {
        expect(scrollToSpy).toHaveBeenCalledWith(0, 420);
      });
    } finally {
      scrollToSpy.mockRestore();
      if (originalScrollXDesc) {
        Object.defineProperty(window, 'scrollX', originalScrollXDesc);
      }
      if (originalScrollYDesc) {
        Object.defineProperty(window, 'scrollY', originalScrollYDesc);
      }
    }
  });

  it('blocks navigation when useBlocker(true) is active and supports reset() and proceed()', async () => {
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'blocker-edit',
            pattern: '^/$',
            params: {} as Record<string, string>,
            component: BlockerEditPage,
          };
        }
        if (pathname === '/users/gemini') {
          return {
            id: 'user-detail',
            pattern: '^/users/gemini$',
            params: { username: 'gemini' },
            component: TestProfilePage,
          };
        }
        return null;
      },
    };

    render(<RouterRoot initialPath="/" manifest={manifest} />);

    expect(screen.getByTestId('blocker-state').textContent).toBe('unblocked');
    expect(screen.getByTestId('blocker-path').textContent).toBe('/');

    const unloadEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByTestId('try-nav'));
    });

    expect(screen.getByTestId('blocker-path').textContent).toBe('/');
    expect(screen.getByTestId('blocker-state').textContent).toBe('blocked');
    expect(screen.getByTestId('blocker-next').textContent).toBe('/users/gemini');

    await act(async () => {
      fireEvent.click(screen.getByTestId('blocker-reset'));
    });

    expect(screen.getByTestId('blocker-state').textContent).toBe('unblocked');
    expect(screen.getByTestId('blocker-path').textContent).toBe('/');
    expect(screen.getByTestId('blocker-next').textContent).toBe('');

    await act(async () => {
      fireEvent.click(screen.getByTestId('try-nav'));
    });

    expect(screen.getByTestId('blocker-state').textContent).toBe('blocked');

    await act(async () => {
      fireEvent.click(screen.getByTestId('blocker-proceed'));
    });

    expect(screen.getByTestId('profile-page').textContent).toBe('User: gemini');
  });

  it('guards popstate transitions in useBlocker and preserves replace option on proceed()', async () => {
    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/') {
          return {
            id: 'blocker-edit',
            pattern: '^/$',
            params: {} as Record<string, string>,
            component: BlockerEditPage,
          };
        }
        if (pathname === '/users/gemini') {
          return {
            id: 'user-detail',
            pattern: '^/users/gemini$',
            params: { username: 'gemini' },
            component: TestProfilePage,
          };
        }
        return null;
      },
    };

    render(<RouterRoot initialPath="/" manifest={manifest} />);

    await act(async () => {
      window.history.replaceState({}, '', '/users/gemini');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    expect(window.location.pathname).toBe('/');
    expect(screen.getByTestId('blocker-path').textContent).toBe('/');
    expect(screen.getByTestId('blocker-state').textContent).toBe('blocked');
    expect(screen.getByTestId('blocker-next').textContent).toBe('/users/gemini');

    await act(async () => {
      fireEvent.click(screen.getByTestId('blocker-reset'));
    });

    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
    try {
      await act(async () => {
        fireEvent.click(screen.getByTestId('try-nav-replace'));
      });

      expect(screen.getByTestId('blocker-state').textContent).toBe('blocked');
      replaceStateSpy.mockClear();

      await act(async () => {
        fireEvent.click(screen.getByTestId('blocker-proceed'));
      });

      expect(screen.getByTestId('profile-page').textContent).toBe('User: gemini');
      expect(replaceStateSpy).toHaveBeenCalledWith(expect.anything(), '', '/users/gemini');
    } finally {
      replaceStateSpy.mockRestore();
    }
  });

  it('deduplicates pre-existing SSR link tags during client head synchronization', async () => {
    const manifestLink = document.createElement('link');
    manifestLink.setAttribute('rel', 'manifest');
    manifestLink.setAttribute('href', '/manifest.webmanifest');
    const iconLink = document.createElement('link');
    iconLink.setAttribute('rel', 'icon');
    iconLink.setAttribute('href', '/favicon.ico');
    document.head.appendChild(manifestLink);
    document.head.appendChild(iconLink);

    const headDef = {
      resolve: () => ({
        links: [
          { rel: 'manifest', href: '/manifest.webmanifest' },
          { rel: 'icon', href: '/favicon.ico' },
        ],
      }),
    };

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) =>
        pathname === '/'
          ? {
              id: 'home-links',
              pattern: '^/$',
              params: {} as Record<string, string>,
              component: Matched404HomePage,
              head: headDef as never,
            }
          : null,
    };

    try {
      render(<RouterRoot initialPath="/" manifest={manifest} />);

      await waitFor(() => {
        expect(document.head.querySelectorAll('link[data-reknew-head="1"]').length).toBe(2);
      });

      expect(document.head.querySelectorAll('link[rel="manifest"]').length).toBe(1);
      expect(document.head.querySelectorAll('link[rel="icon"]').length).toBe(1);
    } finally {
      for (const el of document.head.querySelectorAll('link[rel="manifest"], link[rel="icon"]')) {
        el.remove();
      }
    }
  });

  it('sets history.scrollRestoration to manual while RouterRoot is mounted and restores it on unmount', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(window.history, 'scrollRestoration');
    let scrollRestorationVal: ScrollRestoration = 'auto';
    Object.defineProperty(window.history, 'scrollRestoration', {
      configurable: true,
      get: () => scrollRestorationVal,
      set: (val: ScrollRestoration) => {
        scrollRestorationVal = val;
      },
    });

    const manifest: RouteManifest = {
      routes: [],
      match: () => ({
        id: 'home',
        pattern: '^/$',
        params: {} as Record<string, string>,
        component: Matched404HomePage,
      }),
    };

    try {
      const { unmount } = render(<RouterRoot initialPath="/" manifest={manifest} />);
      expect(window.history.scrollRestoration).toBe('manual');
      unmount();
      expect(window.history.scrollRestoration).toBe('auto');
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window.history, 'scrollRestoration', originalDescriptor);
      } else {
        delete (window.history as unknown as { scrollRestoration?: unknown }).scrollRestoration;
      }
    }
  });
});

function SameRouteProbe({
  holder,
}: {
  holder: { navigate?: (to: string) => void; isNavigating?: boolean };
}) {
  const { navigate, isNavigating } = useRouter();
  holder.navigate = navigate;
  holder.isNavigating = isNavigating;
  return <div data-testid="same-route-nav">{String(isNavigating)}</div>;
}

function RelativeNavProbe({ holder }: { holder: { navigate?: (to: string) => void } }) {
  const { navigate, pathname } = useRouter();
  holder.navigate = navigate;
  return (
    <div>
      <span data-testid="rel-path">{pathname}</span>
      <a data-testid="ext-wrap" href="https://external.example/docs">
        Ext
      </a>
    </div>
  );
}

function InitialQueryProbe() {
  const { pathname, searchParams } = useRouter();
  return (
    <div data-testid="initial-query-probe">{`${pathname}:${searchParams.get('q') ?? ''}`}</div>
  );
}

let queryLayoutMountCount = 0;

function PersistentQueryLayout({ children }: { children: ReactNode }) {
  useEffect(() => {
    queryLayoutMountCount += 1;
  }, []);
  return <div data-testid="persistent-query-layout">{children}</div>;
}

function SearchQueryPage({ searchParams }: { searchParams: URLSearchParams }) {
  const q = searchParams.get('q');
  if (q === 'bad') {
    throw new Error('Query boom');
  }
  if (q === 'missing') {
    throw { $type: 'notFound' };
  }
  return <div data-testid="search-ok">OK:{q}</div>;
}

function HeadOnlyRoutePage() {
  const { isNavigating } = useRouter();
  return <div data-testid="head-only-page">nav:{String(isNavigating)}</div>;
}

function RouterNavStatusProbe({ holder }: { holder: { isNavigating: boolean } }) {
  const { isNavigating } = useRouter();
  holder.isNavigating = isNavigating;
  return null;
}

function GatedSecretPage({
  loader,
}: {
  loader: ReturnType<typeof __createLoaderProxy<Record<string, never>, { secret: string }>>;
}) {
  const data = loader.read({});
  return <div data-testid="gated-secret">{data.secret}</div>;
}

function GatedLoginPage() {
  return (
    <div>
      <div data-testid="login-page">Login Required</div>
      <TestNavButton to="/gated" />
    </div>
  );
}

function LazyBoundaryThrowingPage(): React.ReactElement {
  throw new Error('Lazy boundary boom');
}

function Matched404PostLayout({ children }: { children: ReactNode }) {
  return <section data-testid="matched-404-layout">{children}</section>;
}

function Matched404PostNotFound() {
  return (
    <div data-testid="matched-404-view">
      <span>Post 999 Not Found</span>
      <TestNavButton to="/" />
    </div>
  );
}

function Matched404HomePage() {
  return <div data-testid="home-after-404">Home</div>;
}

const matched404ArticleLoader = __createLoaderProxy<{ postId: string }, { title: string }>(
  'matched404ArticleLoader',
  {
    scope: 'public',
  },
);

function Matched404PostPage() {
  const data = matched404ArticleLoader.read({ postId: '999' });
  return <div data-testid="post-body">{data.title}</div>;
}

const searchQuerySchema = {
  parse(input: unknown) {
    const obj = (input ?? {}) as Record<string, unknown>;
    const rawPage = obj.page !== undefined ? Number(obj.page) : 1;
    const rawSort = typeof obj.sort === 'string' && obj.sort ? obj.sort : 'latest';
    return {
      q: typeof obj.q === 'string' ? obj.q : '',
      page: Number.isFinite(rawPage) ? rawPage : 1,
      sort: rawSort,
    };
  },
};

function SchemaSearchPage() {
  const [params, setSearchParams] = useSearchParams(searchQuerySchema);
  return (
    <div>
      <div data-testid="parsed-search">{`${params.q}|${params.page}|${params.sort}`}</div>
      <button type="button" data-testid="set-page-2" onClick={() => setSearchParams({ page: 2 })} />
      <button
        type="button"
        data-testid="clear-q"
        onClick={() => setSearchParams({ q: undefined })}
      />
      <button
        type="button"
        data-testid="inc-page-replace"
        onClick={() => setSearchParams((prev) => ({ page: prev.page + 1 }), { replace: true })}
      />
    </div>
  );
}

function RawSearchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  return (
    <div>
      <div data-testid="raw-search-val">{searchParams.toString()}</div>
      <button
        type="button"
        data-testid="raw-set-record"
        onClick={() => setSearchParams({ view: 'grid' })}
      />
      <button
        type="button"
        data-testid="raw-set-usp"
        onClick={() => setSearchParams(new URLSearchParams({ mode: 'compact' }))}
      />
    </div>
  );
}

function HierarchicalHeadHomePage() {
  const { navigate } = useRouter();
  return (
    <button type="button" data-testid="to-posts-head" onClick={() => navigate('/posts')}>
      Go Posts
    </button>
  );
}

function HierarchicalHeadPostsPage() {
  return <div data-testid="posts-head-page">Posts</div>;
}

function BlockerEditPage() {
  const { pathname, navigate } = useRouter();
  const blocker = useBlocker(true);
  return (
    <div>
      <div data-testid="blocker-path">{pathname}</div>
      <div data-testid="blocker-state">{blocker.state}</div>
      <div data-testid="blocker-next">{blocker.nextLocation ?? ''}</div>
      <button type="button" data-testid="try-nav" onClick={() => navigate('/users/gemini')} />
      <button
        type="button"
        data-testid="try-nav-replace"
        onClick={() => navigate('/users/gemini', { replace: true })}
      />
      <button type="button" data-testid="blocker-reset" onClick={() => blocker.reset()} />
      <button type="button" data-testid="blocker-proceed" onClick={() => blocker.proceed()} />
    </div>
  );
}
