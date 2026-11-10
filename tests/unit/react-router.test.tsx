import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHead } from '../../packages/reknew/src/runtime/react/head';
import { RouterRoot, useParams, useRouter } from '../../packages/reknew/src/runtime/react/router';
import type {
  NotFoundEnvelope,
  RedirectEnvelope,
  RouteManifest,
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

function SlowPage() {
  const value = activeSuspensePromise ? React.use(activeSuspensePromise) : 'Done';
  return <div data-testid="slow-page">{value}</div>;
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
});
