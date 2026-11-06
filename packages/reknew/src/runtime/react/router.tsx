import type { AnchorHTMLAttributes, ReactNode, Ref } from 'react';
import { createContext, useContext, useState } from 'react';

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
  replace?: boolean;
  prefetch?: 'public' | 'all' | 'intent' | 'none';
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
  const [pathname, _setPathname] = useState(initialPath);

  const value: RouterContextValue = {
    pathname,
    searchParams: new URLSearchParams(),
    navigate: (_to, _options) => {},
    isNavigating: false,
  };

  return <RouterContext value={value}>{children}</RouterContext>;
}

export function Link({ to, children, ...restProps }: LinkProps) {
  return (
    <a href={to} {...restProps}>
      {children}
    </a>
  );
}
