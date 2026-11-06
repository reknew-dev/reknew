import type { AnchorHTMLAttributes, MouseEvent, ReactNode, Ref, RefCallback } from 'react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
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

export interface RouterRootProps {
  initialPath?: string;
  children?: ReactNode;
}

export function RouterRoot({ initialPath = '/', children }: RouterRootProps) {
  const [pathname, setPathname] = useState(() => {
    if (typeof window !== 'undefined' && window.location?.pathname) {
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

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onPopState = () => {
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

  const value: RouterContextValue = {
    pathname,
    searchParams,
    navigate,
    isNavigating,
  };

  return <RouterContext value={value}>{children}</RouterContext>;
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
