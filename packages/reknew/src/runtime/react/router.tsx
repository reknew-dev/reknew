import type {
  AnchorHTMLAttributes,
  ComponentType,
  MouseEvent,
  ReactNode,
  Ref,
  RefCallback,
} from 'react';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ErrorEnvelope, NotFoundEnvelope, RedirectEnvelope, RouteManifest } from '../../types';
import { createPrefetchQueue } from './prefetch-queue';

export type PrefetchStrategy = 'public' | 'all' | 'intent' | 'none';

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
  replace?: boolean;
  prefetch?: PrefetchStrategy;
  ref?: Ref<HTMLAnchorElement>;
  children?: ReactNode;
}

export interface RouterContextValue {
  pathname: string;
  searchParams: URLSearchParams;
  navigate: (to: string, options?: { replace?: boolean }) => void;
  isNavigating: boolean;
}

const RouterContext = createContext<RouterContextValue | null>(null);
const ParamsContext = createContext<Record<string, string>>({});

let reloadRequired = false;

export function setReloadRequired(flag: boolean): void {
  reloadRequired = flag;
}

export function isReloadRequired(): boolean {
  return reloadRequired;
}

export const defaultPrefetchQueue = createPrefetchQueue({ concurrency: 2 });

export function useRouter(): RouterContextValue {
  const context = useContext(RouterContext);
  if (!context) {
    throw new Error('useRouter must be used within a <RouterRoot>');
  }
  return context;
}

export function useParams<T extends Record<string, string> = Record<string, string>>(): T {
  const params = useContext(ParamsContext);
  return params as T;
}

function isRedirectEnvelope(value: unknown): value is RedirectEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'redirect' &&
    typeof (value as Record<string, unknown>).location === 'string'
  );
}

function isNotFoundEnvelope(value: unknown): value is NotFoundEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'notFound'
  );
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).$type === 'error'
  );
}

interface RouteErrorBoundaryProps {
  onRedirect: (location: string) => void;
  onNotFound: () => void;
  notFoundComponent?: ComponentType<unknown>;
  errorComponent?: ComponentType<{ error: unknown; reset: () => void }>;
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  hasError: boolean;
  error: unknown;
}

class RouteErrorBoundary extends React.Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  constructor(props: RouteErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: unknown): RouteErrorBoundaryState {
    return { hasError: true, error };
  }

  override componentDidCatch(error: unknown) {
    if (isRedirectEnvelope(error)) {
      this.props.onRedirect(error.location);
    } else if (isNotFoundEnvelope(error)) {
      this.props.onNotFound();
    }
  }

  reset = () => {
    this.setState({ hasError: false, error: null });
  };

  override render() {
    if (this.state.hasError) {
      if (isRedirectEnvelope(this.state.error)) {
        return null;
      }

      if (isNotFoundEnvelope(this.state.error)) {
        const NotFound = this.props.notFoundComponent ?? DefaultNotFound;
        return <NotFound />;
      }

      if (this.props.errorComponent) {
        const ErrorComponent = this.props.errorComponent;
        return <ErrorComponent error={this.state.error} reset={this.reset} />;
      }
      const message = isErrorEnvelope(this.state.error)
        ? this.state.error.message
        : String(this.state.error);
      return <div>Error: {message}</div>;
    }

    return this.props.children;
  }
}

function DefaultNotFound() {
  return <div>404 Not Found</div>;
}

export interface RouterRootProps {
  initialPath?: string;
  manifest?: RouteManifest;
  notFoundComponent?: ComponentType<unknown>;
  errorComponent?: ComponentType<{ error: unknown; reset: () => void }>;
  children?: ReactNode;
}

export function RouterRoot({
  initialPath = '/',
  manifest,
  notFoundComponent,
  errorComponent,
  children,
}: RouterRootProps) {
  const [pathname, setPathname] = useState(() => {
    if (initialPath && initialPath !== '/') {
      return initialPath;
    }
    if (
      typeof window !== 'undefined' &&
      window.location?.pathname &&
      window.location.pathname !== '/'
    ) {
      return window.location.pathname;
    }
    return initialPath;
  });

  const [searchParams, setSearchParams] = useState(() => {
    if (typeof window !== 'undefined' && window.location?.search) {
      return new URLSearchParams(window.location.search);
    }
    return new URLSearchParams();
  });

  const [isNavigating, setIsNavigating] = useState(false);
  const [notFoundTriggered, setNotFoundTriggered] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onPopState = () => {
      setNotFoundTriggered(false);
      setPathname(window.location.pathname);
      setSearchParams(new URLSearchParams(window.location.search));
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((to: string, options?: { replace?: boolean }) => {
    if (typeof window === 'undefined') return;

    if (isReloadRequired()) {
      window.location.href = to;
      return;
    }

    setNotFoundTriggered(false);
    setIsNavigating(true);

    if (options?.replace) {
      window.history.replaceState(null, '', to);
    } else {
      window.history.pushState(null, '', to);
    }

    try {
      const url = new URL(to, window.location.origin);
      setPathname(url.pathname);
      setSearchParams(url.searchParams);
    } catch {
      setPathname(to);
      setSearchParams(new URLSearchParams());
    } finally {
      setIsNavigating(false);
    }
  }, []);

  const matched = manifest ? manifest.match(pathname) : null;
  const currentParams = matched?.params ?? {};

  let routeElement: ReactNode = null;
  if (manifest) {
    if (!matched || notFoundTriggered) {
      const NotFound = notFoundComponent ?? DefaultNotFound;
      routeElement = <NotFound />;
    } else {
      const Component = matched.component;
      const Layout = matched.layout;
      routeElement = Layout ? (
        <Layout>
          <Component />
        </Layout>
      ) : (
        <Component />
      );
    }
  }

  const routerValue: RouterContextValue = {
    pathname,
    searchParams,
    navigate,
    isNavigating,
  };

  return (
    <RouterContext value={routerValue}>
      <ParamsContext value={currentParams}>
        <RouteErrorBoundary
          key={pathname}
          onRedirect={(location) => navigate(location, { replace: true })}
          onNotFound={() => setNotFoundTriggered(true)}
          notFoundComponent={notFoundComponent}
          errorComponent={errorComponent}
        >
          {children}
          {routeElement}
        </RouteErrorBoundary>
      </ParamsContext>
    </RouterContext>
  );
}

export function Link({
  to,
  replace = false,
  prefetch = 'public',
  onClick,
  onMouseEnter,
  onTouchStart,
  target,
  ref,
  children,
  ...restProps
}: LinkProps) {
  const { navigate } = useRouter();
  const anchorRef = useRef<HTMLAnchorElement | null>(null);

  const mergedRef: RefCallback<HTMLAnchorElement> = useCallback(
    (node: HTMLAnchorElement | null) => {
      anchorRef.current = node;
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref && 'current' in ref) {
        (ref as React.MutableRefObject<HTMLAnchorElement | null>).current = node;
      }
    },
    [ref],
  );

  useEffect(() => {
    if (
      !anchorRef.current ||
      prefetch === 'none' ||
      typeof window === 'undefined' ||
      !('IntersectionObserver' in window)
    ) {
      return;
    }

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          defaultPrefetchQueue.enqueue(async () => {}, `viewport:${to}`);
        }
      }
    });

    observer.observe(anchorRef.current);
    return () => observer.disconnect();
  }, [to, prefetch]);

  const handleMouseEnter = (event: MouseEvent<HTMLAnchorElement>) => {
    onMouseEnter?.(event);
    if (prefetch === 'intent' || prefetch === 'public' || prefetch === 'all') {
      defaultPrefetchQueue.enqueue(async () => {}, `intent:${to}`);
    }
  };

  const handleTouchStart = (event: React.TouchEvent<HTMLAnchorElement>) => {
    onTouchStart?.(event);
    if (prefetch === 'intent' || prefetch === 'public' || prefetch === 'all') {
      defaultPrefetchQueue.enqueue(async () => {}, `intent:${to}`);
    }
  };

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);

    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      event.shiftKey ||
      target === '_blank'
    ) {
      return;
    }

    event.preventDefault();

    if (isReloadRequired()) {
      window.location.href = to;
      return;
    }

    navigate(to, { replace });
  };

  return (
    <a
      ref={mergedRef}
      href={to}
      target={target}
      onClick={handleClick}
      onMouseEnter={handleMouseEnter}
      onTouchStart={handleTouchStart}
      {...restProps}
    >
      {children}
    </a>
  );
}
