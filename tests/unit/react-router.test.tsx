import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RouterRoot, useParams, useRouter } from '../../packages/reknew/src/runtime/react/router';
import type {
  NotFoundEnvelope,
  RedirectEnvelope,
  RouteManifest,
} from '../../packages/reknew/src/types';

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
});
