import type {
  AnchorHTMLAttributes,
  ComponentType,
  MouseEvent,
  ReactNode,
  Ref,
  RefCallback,
} from 'react';
import React, {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { preload } from 'react-dom';
import { isErrorEnvelope, isNotFoundEnvelope, isRedirectEnvelope } from '../../shared/envelopes';
import type {
  AnyServerLoader,
  AppRoutePath,
  DataCache,
  DebugLoaderLogEntry,
  DebugLoaderStatus,
  HeadMetadata,
  NavigationBlocker,
  ReknewRouteMap,
  RouteManifest,
  RoutePreloadFunction,
  Schema,
} from '../../types';
import { parseCacheKey } from '../cache/canonical-json';
import { evalMatchedPreloadEntries, resolveLoaderArgs } from '../route-args';
import { isReloadRequired, setReloadRequired } from '../version-skew';
import {
  createLoaderDebugEntry,
  emitClientDebugEvent,
  loadedChunks,
  partitionChunks,
} from './client-telemetry';
import { DataCacheContext } from './context';
import {
  getRouteHeads,
  isSafeUrlScheme,
  isUnsafeMetaRefresh,
  mergeHeadMetadata,
  sanitizeHeadAttributes,
} from './head';
import { createPrefetchQueue } from './prefetch-queue';

export type PrefetchStrategy = 'public' | 'all' | 'intent' | 'none';

let sharedIoCtor: typeof IntersectionObserver | undefined;
let sharedIo: IntersectionObserver | undefined;
const sharedIoCallbacks = new WeakMap<Element, () => void>();

function getSharedIntersectionObserver(): IntersectionObserver {
  const CurrentCtor = window.IntersectionObserver;
  if (!sharedIo || sharedIoCtor !== CurrentCtor) {
    sharedIo?.disconnect();
    sharedIoCtor = CurrentCtor;
    sharedIo = new CurrentCtor((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          sharedIo?.unobserve(entry.target);
          const cb = sharedIoCallbacks.get(entry.target);
          if (cb) {
            sharedIoCallbacks.delete(entry.target);
            cb();
          }
        }
      }
    });
  }
  return sharedIo;
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: AppRoutePath | (string & {});
  replace?: boolean;
  prefetch?: PrefetchStrategy;
  ref?: Ref<HTMLAnchorElement>;
  children?: ReactNode;
}

export interface RouterContextValue {
  pathname: string;
  searchParams: URLSearchParams;
  navigate: (to: string, options?: { replace?: boolean; bypassBlocker?: boolean }) => void;
  isNavigating: boolean;
  manifest?: RouteManifest;
  registerBlocker?: (fn: (nextTo: string, opts?: { replace?: boolean }) => boolean) => () => void;
}

export const RouterContext = createContext<RouterContextValue | null>(null);
export const ParamsContext = createContext<Record<string, string>>({});

export { isReloadRequired, setReloadRequired };

const ZERO_STALE_PREFETCH_COOLDOWN_MS = 2_000;
const SCROLL_STORAGE_KEY = '__reknew_scroll_positions__';
const MAX_SCROLL_POSITIONS = 50;

function generateNavId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `nav_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function extractNavIdFromState(state: unknown): string | null {
  if (state && typeof state === 'object') {
    const candidate = (state as Record<string, unknown>).__reknewNavId;
    if (typeof candidate === 'string' && candidate.length > 0) {
      return candidate;
    }
  }
  return null;
}

function readScrollPositions(): Array<[string, { x: number; y: number }]> {
  if (typeof window === 'undefined') {
    return [];
  }
  try {
    const raw = window.sessionStorage?.getItem(SCROLL_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const result: Array<[string, { x: number; y: number }]> = [];
    for (const item of parsed) {
      if (
        Array.isArray(item) &&
        typeof item[0] === 'string' &&
        item[1] &&
        typeof item[1] === 'object' &&
        typeof (item[1] as Record<string, unknown>).x === 'number' &&
        typeof (item[1] as Record<string, unknown>).y === 'number'
      ) {
        const coords = item[1] as { x: number; y: number };
        result.push([item[0], { x: coords.x, y: coords.y }]);
      }
    }
    return result;
  } catch {
    return [];
  }
}

function saveScrollPosition(navId: string, x: number, y: number): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    const filtered = readScrollPositions().filter(([id]) => id !== navId);
    filtered.push([navId, { x, y }]);
    const trimmed =
      filtered.length > MAX_SCROLL_POSITIONS
        ? filtered.slice(filtered.length - MAX_SCROLL_POSITIONS)
        : filtered;
    window.sessionStorage?.setItem(SCROLL_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {}
}

function getSavedScrollPosition(navId: string): { x: number; y: number } | undefined {
  const entries = readScrollPositions();
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i];
    if (item && item[0] === navId) {
      return item[1];
    }
  }
  return undefined;
}

const zeroStalePrefetchHistory = new WeakMap<
  DataCache,
  Map<string, { at: number; revision: number }>
>();

function getZeroStalePrefetchMap(cache: DataCache): Map<string, { at: number; revision: number }> {
  let map = zeroStalePrefetchHistory.get(cache);
  if (!map) {
    map = new Map();
    zeroStalePrefetchHistory.set(cache, map);
  }
  return map;
}

function parseNavigationUrl(
  to: string,
  currentRoutePath?: string,
): {
  url: URL;
  isExternal: boolean;
  isNonHttp: boolean;
} {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://reknew.local';
  const base =
    currentRoutePath !== undefined
      ? new URL(currentRoutePath, origin).href
      : typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : 'http://reknew.local';
  const url = new URL(to, base);
  const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
  const isExternal = to.startsWith('//') || (isHttp && url.origin !== origin);
  return { url, isExternal, isNonHttp: !isHttp };
}

export const defaultPrefetchQueue = createPrefetchQueue({ concurrency: 2 });

export function useRouter(): RouterContextValue {
  const context = useContext(RouterContext);
  if (!context) {
    throw new Error('useRouter must be used within a <RouterRoot>');
  }
  return context;
}

export function useParams<
  T extends keyof ReknewRouteMap | Record<string, string | undefined> = Record<string, string>,
>(): T extends keyof ReknewRouteMap ? ReknewRouteMap[T] : T {
  return useContext(ParamsContext) as T extends keyof ReknewRouteMap ? ReknewRouteMap[T] : T;
}

/** Updater accepted by `setSearchParams` in schema-validated mode. */
export type SearchParamsUpdater<T> = Partial<T> | ((prev: T) => Partial<T>);

type RawSearchParamsRecord = Record<string, string | number | boolean | null | undefined>;

type RawSearchParamsUpdater =
  | URLSearchParams
  | RawSearchParamsRecord
  | ((prev: URLSearchParams) => URLSearchParams | RawSearchParamsRecord);

function applySearchParamsRecord(next: URLSearchParams, record: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(record)) {
    if (v === undefined || v === null || v === '') {
      next.delete(k);
    } else {
      next.set(k, String(v));
    }
  }
}

/**
 * Reads and validates active query parameters using the provided schema and returns `[params, setSearchParams]`.
 */
export function useSearchParams<TOutput extends Record<string, unknown>, TInput = TOutput>(
  schema: Schema<TOutput, TInput>,
): [TOutput, (updater: SearchParamsUpdater<TOutput>, options?: { replace?: boolean }) => void];
/**
 * Reads active query parameters as `URLSearchParams` and returns `[searchParams, setSearchParams]`.
 */
export function useSearchParams(): [
  URLSearchParams,
  (updater: RawSearchParamsUpdater, options?: { replace?: boolean }) => void,
];
export function useSearchParams<TOutput extends Record<string, unknown>, TInput = TOutput>(
  schema?: Schema<TOutput, TInput>,
): [
  TOutput | URLSearchParams,
  (
    updater: SearchParamsUpdater<TOutput> | RawSearchParamsUpdater,
    options?: { replace?: boolean },
  ) => void,
] {
  const { pathname, searchParams, navigate } = useRouter();
  const searchKey = searchParams.toString();

  const parsedValue = useMemo(() => {
    const current = new URLSearchParams(searchKey);
    if (schema) {
      return schema.parse(Object.fromEntries(current.entries()));
    }
    return current;
  }, [schema, searchKey]);

  const setSearchParams = useCallback(
    (
      updater: SearchParamsUpdater<TOutput> | RawSearchParamsUpdater,
      options?: { replace?: boolean },
    ) => {
      const base = new URLSearchParams(searchKey);
      let next: URLSearchParams;

      if (schema) {
        const prevParsed = parsedValue as TOutput;
        const partial =
          typeof updater === 'function'
            ? (updater as (prev: TOutput) => Partial<TOutput>)(prevParsed)
            : (updater as Partial<TOutput>);
        next = new URLSearchParams(base);
        if (partial && typeof partial === 'object') {
          applySearchParamsRecord(next, partial as Record<string, unknown>);
        }
      } else {
        const resolved =
          typeof updater === 'function'
            ? (updater as (prev: URLSearchParams) => URLSearchParams | RawSearchParamsRecord)(base)
            : (updater as URLSearchParams | RawSearchParamsRecord);
        if (resolved instanceof URLSearchParams) {
          next = new URLSearchParams(resolved);
        } else {
          next = new URLSearchParams(base);
          if (resolved && typeof resolved === 'object') {
            applySearchParamsRecord(next, resolved as Record<string, unknown>);
          }
        }
      }

      const qs = next.toString();
      navigate(qs ? `${pathname}?${qs}` : pathname, { replace: options?.replace });
    },
    [schema, searchKey, parsedValue, navigate, pathname],
  );

  return [parsedValue, setSearchParams];
}

export { resolveLoaderArgs };

interface RouteErrorBoundaryProps {
  resetKey?: string;
  onRedirect: (location: string) => void;
  onNotFound: () => void;
  onError?: (error: unknown) => void;
  onRenderError?: (error: unknown) => void;
  onReset?: () => void;
  loadingComponent?: ComponentType<unknown>;
  notFoundComponent?: ComponentType<unknown>;
  errorComponent?: ComponentType<{ error: unknown; reset: () => void }>;
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  hasError: boolean;
  error: unknown;
  prevResetKey?: string;
}

class RouteErrorBoundary extends React.Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
  static displayName = 'RouteErrorBoundary';

  constructor(props: RouteErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null, prevResetKey: props.resetKey };
  }

  static getDerivedStateFromProps(
    props: RouteErrorBoundaryProps,
    state: RouteErrorBoundaryState,
  ): Partial<RouteErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return {
        hasError: false,
        error: null,
        prevResetKey: props.resetKey,
      };
    }
    return null;
  }

  static getDerivedStateFromError(error: unknown): Partial<RouteErrorBoundaryState> {
    return { hasError: true, error };
  }

  override componentDidCatch(error: unknown) {
    this.props.onError?.(error);
    if (isRedirectEnvelope(error)) {
      this.props.onRedirect(error.location);
    } else if (isNotFoundEnvelope(error)) {
      this.props.onNotFound();
    }
  }

  reset = () => {
    this.props.onReset?.();
    this.setState({ hasError: false, error: null });
  };

  override render() {
    if (this.state.hasError) {
      if (isRedirectEnvelope(this.state.error)) {
        return null;
      }

      const LoadingFallback = this.props.loadingComponent
        ? React.createElement(this.props.loadingComponent)
        : null;

      if (isNotFoundEnvelope(this.state.error)) {
        const NotFound = this.props.notFoundComponent ?? DefaultNotFound;
        return (
          <Suspense fallback={LoadingFallback}>
            <NotFound />
          </Suspense>
        );
      }

      this.props.onRenderError?.(this.state.error);

      if (this.props.errorComponent) {
        const ErrorComponent = this.props.errorComponent;
        return (
          <Suspense fallback={LoadingFallback}>
            <ErrorComponent error={this.state.error} reset={this.reset} />
          </Suspense>
        );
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

function RouteResolvedMarker({
  pathname,
  onResolved,
}: {
  pathname: string;
  onResolved: () => void;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname triggers resolution callback on route commit
  useLayoutEffect(() => {
    onResolved();
  }, [pathname, onResolved]);
  return null;
}

export interface RouterRootProps {
  initialPath?: string;
  /** When true, initializes the matched route directly in its not-found state for SSR 404 hydration parity. */
  initialNotFound?: boolean;
  manifest?: RouteManifest;
  loadingComponent?: ComponentType<unknown>;
  notFoundComponent?: ComponentType<unknown>;
  errorComponent?: ComponentType<{ error: unknown; reset: () => void }>;
  onRouteError?: (error: unknown) => void;
  /** Internal flag enabled during static shell rendering to detect route-level suspension. */
  shellMode?: boolean;
  children?: ReactNode;
}

function clearManagedHeadTags(): void {
  if (typeof document === 'undefined' || !document.head) {
    return;
  }
  for (const el of document.head.querySelectorAll('[data-reknew-head="1"]')) {
    el.remove();
  }
}

function syncHeadTags(meta: HeadMetadata): void {
  if (meta.title) {
    document.title = meta.title;
  }
  if (typeof document === 'undefined' || !document.head) {
    return;
  }
  clearManagedHeadTags();
  if (meta.meta) {
    for (const item of meta.meta) {
      if (isUnsafeMetaRefresh(item)) {
        continue;
      }
      const attrs = sanitizeHeadAttributes(item);
      if (attrs.length === 0) {
        continue;
      }
      let nameVal: string | undefined;
      let propVal: string | undefined;
      for (const [k, v] of attrs) {
        const lower = k.toLowerCase();
        if (lower === 'name') {
          nameVal = v;
        } else if (lower === 'property') {
          propVal = v;
        }
      }
      if (nameVal !== undefined || propVal !== undefined) {
        for (const existing of document.head.querySelectorAll('meta')) {
          if (existing.getAttribute('data-reknew-head') === '1') {
            continue;
          }
          if (
            (nameVal !== undefined && existing.getAttribute('name') === nameVal) ||
            (propVal !== undefined && existing.getAttribute('property') === propVal)
          ) {
            existing.remove();
          }
        }
      }
      const el = document.createElement('meta');
      for (const [k, v] of attrs) {
        el.setAttribute(k, v);
      }
      el.setAttribute('data-reknew-head', '1');
      document.head.appendChild(el);
    }
  }
  if (meta.links) {
    for (const item of meta.links) {
      const attrs = sanitizeHeadAttributes(item);
      if (attrs.length === 0) {
        continue;
      }
      let relVal: string | undefined;
      let hrefVal: string | undefined;
      let asVal: string | undefined;
      for (const [k, v] of attrs) {
        const lower = k.toLowerCase();
        if (lower === 'rel') {
          relVal = v;
        } else if (lower === 'href') {
          hrefVal = v;
        } else if (lower === 'as') {
          asVal = v;
        }
      }
      if (relVal === 'canonical' || relVal === 'manifest') {
        for (const existing of document.head.querySelectorAll('link')) {
          if (existing.getAttribute('data-reknew-head') === '1') {
            continue;
          }
          if (existing.getAttribute('rel') === relVal) {
            existing.remove();
          }
        }
      } else if (relVal && hrefVal) {
        for (const existing of document.head.querySelectorAll('link')) {
          if (existing.getAttribute('data-reknew-head') === '1') {
            continue;
          }
          if (
            existing.getAttribute('rel') === relVal &&
            existing.getAttribute('href') === hrefVal &&
            (asVal === undefined || existing.getAttribute('as') === asVal)
          ) {
            existing.remove();
          }
        }
      }
      const el = document.createElement('link');
      for (const [k, v] of attrs) {
        el.setAttribute(k, v);
      }
      el.setAttribute('data-reknew-head', '1');
      document.head.appendChild(el);
    }
  }
  if (meta.scripts) {
    const hasLdJson = meta.scripts.some(
      (item) => 'json' in item && item.type === 'application/ld+json',
    );
    if (hasLdJson) {
      for (const existing of document.head.querySelectorAll('script[type="application/ld+json"]')) {
        if (existing.getAttribute('data-reknew-head') === '1') {
          continue;
        }
        existing.remove();
      }
    }
    for (const item of meta.scripts) {
      if ('json' in item && item.type === 'application/ld+json') {
        const el = document.createElement('script');
        el.type = 'application/ld+json';
        el.setAttribute('data-reknew-head', '1');
        if (item.id) {
          el.id = item.id;
        }
        el.textContent = JSON.stringify(item.json);
        document.head.appendChild(el);
      }
    }
  }
}

export function RouterRoot({
  initialPath,
  initialNotFound,
  manifest,
  loadingComponent,
  notFoundComponent,
  errorComponent,
  onRouteError,
  shellMode,
  children,
}: RouterRootProps) {
  const cacheContext = useContext(DataCacheContext);

  const [pathname, setPathname] = useState(() => {
    if (initialPath !== undefined) {
      return new URL(initialPath, 'http://reknew.local').pathname;
    }
    if (typeof window !== 'undefined' && window.location?.pathname) {
      return window.location.pathname;
    }
    return '/';
  });

  const [searchParams, setSearchParams] = useState(() => {
    if (initialPath !== undefined) {
      return new URLSearchParams(new URL(initialPath, 'http://reknew.local').search);
    }
    if (typeof window !== 'undefined' && window.location?.search) {
      return new URLSearchParams(window.location.search);
    }
    return new URLSearchParams();
  });

  const [isNavigating, setIsNavigating] = useState(false);
  const [notFoundMode, setNotFoundMode] = useState<'none' | 'route' | 'root'>(() =>
    initialNotFound ? 'route' : 'none',
  );
  const [resolvedVersion, setResolvedVersion] = useState(0);
  const navStartTimeRef = useRef<number | null>(null);
  const initialTitleRef = useRef<string | null>(null);
  const pendingHashRef = useRef<string | null>(null);
  const currentNavIdRef = useRef<string | null>(null);
  const pendingScrollRestoreRef = useRef<{ x: number; y: number } | null>(null);
  const blockersRef = useRef<Set<(nextTo: string, opts?: { replace?: boolean }) => boolean>>(
    new Set(),
  );
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const registerBlocker = useCallback(
    (fn: (nextTo: string, opts?: { replace?: boolean }) => boolean) => {
      blockersRef.current.add(fn);
      return () => {
        blockersRef.current.delete(fn);
      };
    },
    [],
  );

  useEffect(() => {
    if (typeof document !== 'undefined' && initialTitleRef.current === null) {
      initialTitleRef.current = document.title;
    }
    let prevScrollRestoration: ScrollRestoration | null = null;
    if (typeof window !== 'undefined') {
      if (currentNavIdRef.current === null) {
        const existingState =
          window.history.state && typeof window.history.state === 'object'
            ? (window.history.state as Record<string, unknown>)
            : null;
        const existingId = extractNavIdFromState(existingState);
        const navId = existingId ?? generateNavId();
        currentNavIdRef.current = navId;
        if (!existingId) {
          try {
            const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
            window.history.replaceState(
              { ...(existingState ?? {}), __reknewNavId: navId },
              '',
              currentHref,
            );
          } catch {}
        }
      }
      if ('scrollRestoration' in window.history) {
        prevScrollRestoration = window.history.scrollRestoration;
        window.history.scrollRestoration = 'manual';
      }
    }
    return () => {
      if (
        prevScrollRestoration !== null &&
        typeof window !== 'undefined' &&
        'scrollRestoration' in window.history
      ) {
        window.history.scrollRestoration = prevScrollRestoration;
      }
    };
  }, []);
  const searchParamsKeyRef = useRef(searchParams.toString());
  searchParamsKeyRef.current = searchParams.toString();
  const prevLayoutChunksRef = useRef<Set<string>>(
    new Set(manifest?.match(pathname)?.layoutChunks ?? []),
  );

  const syncHoistedKeysForRoute = useCallback(
    (targetPathname: string, targetSearchParams: URLSearchParams) => {
      if (!manifest || !cacheContext?.cache?.trackHoistedKeys) {
        return;
      }
      const targetMatched = manifest.match(targetPathname);
      const hoistedKeys: string[] = [];
      if (targetMatched?.loaders) {
        for (const l of targetMatched.loaders) {
          const resolvedArgs = resolveLoaderArgs(l, targetMatched.params, targetSearchParams);
          const key = cacheContext.cache.getMemoizedKey(l.id, resolvedArgs);
          hoistedKeys.push(key);
        }
      }
      for (const item of evalMatchedPreloadEntries(targetMatched, targetSearchParams)) {
        const key = cacheContext.cache.getMemoizedKey(item.loader.id, item.args);
        hoistedKeys.push(key);
      }
      cacheContext.cache.trackHoistedKeys(hoistedKeys);
    },
    [manifest, cacheContext],
  );

  const handleRouteResolved = useCallback(() => {
    setIsNavigating(false);
    setResolvedVersion((v) => v + 1);
    if (pendingHashRef.current !== null && typeof document !== 'undefined') {
      const hashId = pendingHashRef.current;
      pendingHashRef.current = null;
      try {
        document.getElementById(decodeURIComponent(hashId))?.scrollIntoView?.();
      } catch {}
    }
    if (pendingScrollRestoreRef.current !== null && typeof window !== 'undefined') {
      const pos = pendingScrollRestoreRef.current;
      pendingScrollRestoreRef.current = null;
      window.scrollTo?.(pos.x, pos.y);
    }
    if (
      navStartTimeRef.current !== null &&
      typeof import.meta !== 'undefined' &&
      (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true
    ) {
      const navDuration =
        typeof performance !== 'undefined' ? performance.now() - navStartTimeRef.current : 0;
      navStartTimeRef.current = null;
      if (manifest) {
        const currentMatched = manifest.match(pathname);
        if (currentMatched) {
          const currentLayoutChunkSet = new Set(currentMatched.layoutChunks ?? []);
          const swappedChunks = (currentMatched.chunks ?? []).filter(
            (chunk) =>
              !(prevLayoutChunksRef.current.has(chunk) && currentLayoutChunkSet.has(chunk)),
          );
          prevLayoutChunksRef.current = currentLayoutChunkSet;
          const chunkGroups = partitionChunks(swappedChunks);
          const loaderEntries: DebugLoaderLogEntry[] = [];
          const seenKeys = new Set<string>();

          if (currentMatched.loaders) {
            for (const loader of currentMatched.loaders) {
              const resolvedArgs = resolveLoaderArgs(loader, currentMatched.params, searchParams);
              const key = cacheContext?.cache
                ? cacheContext.cache.getMemoizedKey(loader.id, resolvedArgs)
                : `${loader.id}:${JSON.stringify(resolvedArgs)}`;
              seenKeys.add(key);
              loaderEntries.push(
                createLoaderDebugEntry(loader, resolvedArgs, cacheContext, undefined, 0.0),
              );
            }
          }

          for (const item of evalMatchedPreloadEntries(currentMatched, searchParams)) {
            const key = cacheContext?.cache
              ? cacheContext.cache.getMemoizedKey(item.loader.id, item.args)
              : `${item.loader.id}:${JSON.stringify(item.args)}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              loaderEntries.push(
                createLoaderDebugEntry(item.loader, item.args, cacheContext, undefined, 0.0),
              );
            }
          }

          if (cacheContext?.cache?.getUnhoistedKeys) {
            const unhoistedKeys = cacheContext.cache.getUnhoistedKeys();
            for (const key of unhoistedKeys) {
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                const { loaderId, args: parsedArgs } = parseCacheKey(key);
                loaderEntries.push(
                  createLoaderDebugEntry(
                    { id: loaderId, options: { scope: 'private' } },
                    parsedArgs ?? {},
                    cacheContext,
                    undefined,
                    0.0,
                    'unhoisted',
                  ),
                );
              }
            }
          }

          if (cacheContext?.getActiveLoaders) {
            const activeLoaders = cacheContext.getActiveLoaders();
            for (const active of activeLoaders) {
              const key =
                active.key ??
                (cacheContext.cache
                  ? cacheContext.cache.getMemoizedKey(active.loaderId, active.args)
                  : `${active.loaderId}:${JSON.stringify(active.args)}`);
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                loaderEntries.push(
                  createLoaderDebugEntry(
                    active.loader ?? { id: active.loaderId, options: { scope: 'private' } },
                    active.args,
                    cacheContext,
                    undefined,
                    0.0,
                    'unhoisted',
                  ),
                );
              }
            }
          }

          emitClientDebugEvent({
            kind: 'client',
            type: 'CSR',
            path: pathname,
            durationMs: navDuration,
            chunks: chunkGroups.length > 0 ? chunkGroups : undefined,
            loaders: loaderEntries.length > 0 ? loaderEntries : undefined,
          });
        }
      }
    }
  }, [manifest, pathname, searchParams, cacheContext]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onPopState = () => {
      if (isReloadRequired()) {
        window.location.reload();
        return;
      }
      const nextPathname = window.location.pathname;
      const nextSearch = window.location.search;
      const nextHash = window.location.hash;
      const nextFullPath = `${nextPathname}${nextSearch}${nextHash}`;
      const nextSearchParams = new URLSearchParams(nextSearch);
      const isSameRoute =
        nextPathname === pathnameRef.current &&
        nextSearchParams.toString() === searchParamsKeyRef.current;
      if (!isSameRoute && blockersRef.current.size > 0) {
        let blocked = false;
        for (const fn of blockersRef.current) {
          if (fn(nextFullPath, { replace: false })) {
            blocked = true;
            break;
          }
        }
        if (blocked) {
          const prevUrl = `${pathnameRef.current}${searchParamsKeyRef.current ? `?${searchParamsKeyRef.current}` : ''}`;
          window.history.pushState(
            { __reknewNavId: currentNavIdRef.current ?? generateNavId() },
            '',
            prevUrl,
          );
          return;
        }
      }
      if (typeof window !== 'undefined' && window.__REKNEW_SHELL__) {
        window.__REKNEW_SHELL__ = false;
        cacheContext?.cache?.setSuspendOnMissing(false, { flushPending: true });
      }
      if (currentNavIdRef.current) {
        saveScrollPosition(currentNavIdRef.current, window.scrollX, window.scrollY);
      }
      const targetNavId = extractNavIdFromState(window.history.state);
      pendingScrollRestoreRef.current = targetNavId
        ? (getSavedScrollPosition(targetNavId) ?? null)
        : null;
      currentNavIdRef.current = targetNavId ?? generateNavId();
      cacheContext?.cache.clearInitialRevalidateSkips();
      navStartTimeRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
      if (manifest) {
        prevLayoutChunksRef.current = new Set(
          manifest.match(pathnameRef.current)?.layoutChunks ?? [],
        );
      }
      syncHoistedKeysForRoute(nextPathname, nextSearchParams);
      setNotFoundMode('none');
      setIsNavigating(isSameRoute ? false : Boolean(manifest));
      setPathname(nextPathname);
      setSearchParams(nextSearchParams);
    };

    window.addEventListener('popstate', onPopState);
    const unsubScope = cacheContext?.cache?.subscribeUserScope?.(() => {
      if (cacheContext?.cache) {
        zeroStalePrefetchHistory.delete(cacheContext.cache);
      }
    });
    return () => {
      window.removeEventListener('popstate', onPopState);
      unsubScope?.();
    };
  }, [cacheContext, manifest, syncHoistedKeysForRoute]);

  const navigate = useCallback(
    (to: string, options?: { replace?: boolean; bypassBlocker?: boolean }) => {
      if (typeof window === 'undefined') return;
      if (!isSafeUrlScheme(to)) {
        return;
      }

      const currentQueryStr = searchParams.toString();
      const currentRouteBase = `${pathname}${currentQueryStr ? `?${currentQueryStr}` : ''}`;
      let parsed: { url: URL; isExternal: boolean; isNonHttp: boolean };
      try {
        parsed = parseNavigationUrl(to, currentRouteBase);
      } catch {
        if (options?.bypassBlocker !== true && blockersRef.current.size > 0) {
          for (const fn of blockersRef.current) {
            if (fn(to, { replace: options?.replace })) {
              return;
            }
          }
        }
        if (isReloadRequired()) {
          window.location.href = to;
          return;
        }
        window.location.assign(to);
        return;
      }

      const isSameRoute =
        !parsed.isNonHttp &&
        !parsed.isExternal &&
        parsed.url.pathname === pathname &&
        parsed.url.searchParams.toString() === currentQueryStr;

      if (!isSameRoute && options?.bypassBlocker !== true && blockersRef.current.size > 0) {
        for (const fn of blockersRef.current) {
          if (fn(to, { replace: options?.replace })) {
            return;
          }
        }
      }

      if (isReloadRequired()) {
        window.location.href = to;
        return;
      }

      if (typeof window !== 'undefined' && window.__REKNEW_SHELL__) {
        window.__REKNEW_SHELL__ = false;
        cacheContext?.cache?.setSuspendOnMissing(false, { flushPending: true });
      }

      if (parsed.isNonHttp || parsed.isExternal) {
        if (!isSafeUrlScheme(parsed.url.href)) {
          return;
        }
        if (options?.replace) {
          window.location.replace(parsed.url.href);
        } else {
          window.location.assign(parsed.url.href);
        }
        return;
      }

      const internalTarget = `${parsed.url.pathname}${parsed.url.search}${parsed.url.hash}`;

      cacheContext?.cache.clearInitialRevalidateSkips();
      navStartTimeRef.current = typeof performance !== 'undefined' ? performance.now() : 0;
      if (manifest) {
        prevLayoutChunksRef.current = new Set(manifest.match(pathname)?.layoutChunks ?? []);
      }
      setNotFoundMode('none');
      setIsNavigating(isSameRoute ? false : Boolean(manifest));

      pendingScrollRestoreRef.current = null;
      if (currentNavIdRef.current) {
        saveScrollPosition(currentNavIdRef.current, window.scrollX, window.scrollY);
      }

      if (options?.replace) {
        const replaceNavId = currentNavIdRef.current ?? generateNavId();
        currentNavIdRef.current = replaceNavId;
        window.history.replaceState({ __reknewNavId: replaceNavId }, '', internalTarget);
      } else {
        const nextNavId = generateNavId();
        window.history.pushState({ __reknewNavId: nextNavId }, '', internalTarget);
        currentNavIdRef.current = nextNavId;
      }

      syncHoistedKeysForRoute(parsed.url.pathname, parsed.url.searchParams);
      setPathname(parsed.url.pathname);
      setSearchParams(parsed.url.searchParams);

      if (parsed.url.hash) {
        const hashId = parsed.url.hash.slice(1);
        if (isSameRoute) {
          pendingHashRef.current = null;
          try {
            document.getElementById(decodeURIComponent(hashId))?.scrollIntoView?.();
          } catch {}
        } else {
          pendingHashRef.current = hashId;
        }
      } else if (!isSameRoute) {
        pendingHashRef.current = null;
        window.scrollTo?.(0, 0);
      }
    },
    [cacheContext, manifest, pathname, searchParams, syncHoistedKeysForRoute],
  );

  const matched = useMemo(() => (manifest ? manifest.match(pathname) : null), [manifest, pathname]);
  const currentParams = useMemo(() => matched?.params ?? {}, [matched]);
  const searchParamsKey = searchParams.toString();

  useEffect(() => {
    if (resolvedVersion < 0 || typeof document === 'undefined') {
      return;
    }
    const routeHeads = getRouteHeads(matched);
    if (routeHeads.length === 0) {
      clearManagedHeadTags();
      if (initialTitleRef.current !== null && document.title !== initialTitleRef.current) {
        document.title = initialTitleRef.current;
      }
      return;
    }
    let cancelled = false;
    let latestCallId = 0;
    const fetchedHeadLoaders = new Set<object>();
    const effectiveSearchParams = new URLSearchParams(searchParamsKey);
    const headEntries = routeHeads.map((headDef) => ({
      headDef,
      headArgs: headDef.loader
        ? headDef.getArgs
          ? headDef.getArgs({ params: currentParams, searchParams: effectiveSearchParams })
          : currentParams
        : undefined,
    }));

    const updateHead = () => {
      const headDatas: unknown[] = [];
      for (const { headDef, headArgs } of headEntries) {
        let headData: unknown;
        if (headDef.loader && cacheContext) {
          headData = cacheContext.cache.getData(headDef.loader, headArgs);
          if (headData === undefined) {
            if (!fetchedHeadLoaders.has(headDef.loader)) {
              fetchedHeadLoaders.add(headDef.loader);
              void cacheContext.cache.fetch(headDef.loader, headArgs).catch(() => {});
            }
            return;
          }
          if (isRedirectEnvelope(headData) || isNotFoundEnvelope(headData)) {
            return;
          }
        }
        headDatas.push(headData);
      }
      const callId = ++latestCallId;
      let resolvedMetasPromise: Promise<HeadMetadata[]>;
      try {
        resolvedMetasPromise = Promise.all(
          headEntries.map(({ headDef }, idx) =>
            Promise.resolve(
              headDef.resolve({
                data: headDatas[idx],
                params: currentParams,
                searchParams: effectiveSearchParams,
              }),
            ),
          ),
        );
      } catch {
        return;
      }
      resolvedMetasPromise
        .then((metas) => {
          if (!cancelled && callId === latestCallId) {
            const merged = mergeHeadMetadata(metas);
            if (
              !merged.title &&
              initialTitleRef.current !== null &&
              document.title !== initialTitleRef.current
            ) {
              document.title = initialTitleRef.current;
            }
            syncHeadTags(merged);
          }
        })
        .catch(() => {});
    };

    updateHead();
    const unsubscribers: Array<() => void> = [];
    if (cacheContext?.cache?.subscribe) {
      for (const { headDef, headArgs } of headEntries) {
        if (headDef.loader) {
          unsubscribers.push(cacheContext.cache.subscribe(headDef.loader, headArgs, updateHead));
        }
      }
    }

    return () => {
      cancelled = true;
      for (const unsub of unsubscribers) {
        unsub();
      }
    };
  }, [matched, currentParams, searchParamsKey, cacheContext, resolvedVersion]);

  const EffectiveNotFound =
    matched?.notFound ?? notFoundComponent ?? manifest?.notFound ?? DefaultNotFound;
  const EffectiveError = matched?.error ?? errorComponent ?? manifest?.error;
  const EffectiveLoading = matched?.loading ?? loadingComponent;

  let routeElement: ReactNode = null;
  if (manifest) {
    if (!matched || notFoundMode !== 'none') {
      let notFoundContent: ReactNode = (
        <Suspense fallback={EffectiveLoading ? <EffectiveLoading /> : null}>
          <EffectiveNotFound />
          <RouteResolvedMarker pathname={pathname} onResolved={handleRouteResolved} />
        </Suspense>
      );
      if (!matched && manifest.rootLayout) {
        const RootLayoutComp = manifest.rootLayout;
        notFoundContent = (
          <Suspense fallback={EffectiveLoading ? <EffectiveLoading /> : null}>
            <RootLayoutComp params={currentParams} searchParams={searchParams}>
              {notFoundContent}
            </RootLayoutComp>
          </Suspense>
        );
      } else if (matched && notFoundMode === 'route') {
        const nfLayouts =
          matched.layouts && matched.layouts.length > 0
            ? matched.layouts
            : matched.layout
              ? [matched.layout]
              : [];
        for (let i = nfLayouts.length - 1; i >= 0; i--) {
          const LayoutComp = nfLayouts[i];
          if (LayoutComp) {
            notFoundContent = (
              <Suspense fallback={EffectiveLoading ? <EffectiveLoading /> : null}>
                <LayoutComp params={currentParams} searchParams={searchParams}>
                  {notFoundContent}
                </LayoutComp>
              </Suspense>
            );
          }
        }
      }
      routeElement = (
        <RouteErrorBoundary
          key={pathname}
          onRedirect={(location) => navigate(location, { replace: true })}
          onNotFound={() => setNotFoundMode('root')}
          onError={() => setIsNavigating(false)}
          onRenderError={onRouteError}
          onReset={() => cacheContext?.cache?.clearErrorEntries?.()}
          loadingComponent={EffectiveLoading}
          notFoundComponent={EffectiveNotFound}
          errorComponent={EffectiveError}
        >
          {notFoundContent}
        </RouteErrorBoundary>
      );
    } else {
      const Component = matched.component;
      const layoutList =
        matched.layouts && matched.layouts.length > 0
          ? matched.layouts
          : matched.layout
            ? [matched.layout]
            : [];
      const boundaryResetKey = `${pathname}?${searchParams.toString()}`;
      let content: ReactNode = (
        <RouteErrorBoundary
          key={boundaryResetKey}
          resetKey={boundaryResetKey}
          onRedirect={(location) => navigate(location, { replace: true })}
          onNotFound={() => {}}
          onError={() => setIsNavigating(false)}
          onRenderError={onRouteError}
          onReset={() => cacheContext?.cache?.clearErrorEntries?.()}
          loadingComponent={EffectiveLoading}
          notFoundComponent={EffectiveNotFound}
          errorComponent={EffectiveError}
        >
          <Suspense
            fallback={
              shellMode ? (
                <template data-reknew-shell-suspended="1" />
              ) : EffectiveLoading ? (
                <EffectiveLoading />
              ) : null
            }
          >
            <Component params={currentParams} searchParams={searchParams} />
            <RouteResolvedMarker pathname={pathname} onResolved={handleRouteResolved} />
          </Suspense>
        </RouteErrorBoundary>
      );

      for (let i = layoutList.length - 1; i >= 0; i--) {
        const LayoutComponent = layoutList[i];
        if (LayoutComponent) {
          content = (
            <LayoutComponent params={currentParams} searchParams={searchParams}>
              {content}
            </LayoutComponent>
          );
        }
      }

      routeElement = (
        <RouteErrorBoundary
          resetKey={boundaryResetKey}
          onRedirect={(location) => navigate(location, { replace: true })}
          onNotFound={() => setNotFoundMode('root')}
          onError={() => setIsNavigating(false)}
          onRenderError={onRouteError}
          onReset={() => cacheContext?.cache?.clearErrorEntries?.()}
          loadingComponent={EffectiveLoading}
          notFoundComponent={EffectiveNotFound}
          errorComponent={EffectiveError}
        >
          <Suspense
            fallback={
              shellMode ? (
                <template data-reknew-shell-suspended="1" />
              ) : EffectiveLoading ? (
                <EffectiveLoading />
              ) : null
            }
          >
            {content}
          </Suspense>
        </RouteErrorBoundary>
      );
    }
  }

  const routerValue: RouterContextValue = useMemo(
    () => ({
      pathname,
      searchParams,
      navigate,
      isNavigating,
      manifest,
      registerBlocker,
    }),
    [pathname, searchParams, navigate, isNavigating, manifest, registerBlocker],
  );

  return (
    <RouterContext value={routerValue}>
      <ParamsContext value={currentParams}>
        {children}
        {routeElement}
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
  const { navigate, manifest, pathname, searchParams } = useRouter();
  const cacheContext = useContext(DataCacheContext);
  const anchorRef = useRef<HTMLAnchorElement | null>(null);
  const preloadedOnViewportRef = useRef<string | null>(null);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const currentQuery = searchParams ? searchParams.toString() : '';
  const currentRouteBase = `${pathname}${currentQuery ? `?${currentQuery}` : ''}`;
  let parsedNav: { url: URL; isExternal: boolean; isNonHttp: boolean } | null = null;
  try {
    parsedNav = parseNavigationUrl(to, currentRouteBase);
  } catch {
    parsedNav = null;
  }

  const targetPath = parsedNav ? parsedNav.url.pathname : to.split('?')[0] || '/';
  const targetQuery = parsedNav ? parsedNav.url.searchParams.toString() : (to.split('?')[1] ?? '');
  const targetHash = parsedNav ? parsedNav.url.hash : '';
  const isExternal = parsedNav ? parsedNav.isExternal : false;
  const isNonHttp = parsedNav ? parsedNav.isNonHttp : false;
  const isSamePathAndQuery =
    !isExternal && !isNonHttp && targetPath === pathname && targetQuery === currentQuery;
  const isCurrentRoute = isSamePathAndQuery && !targetHash;

  const mergedRef: RefCallback<HTMLAnchorElement> = useCallback(
    (node: HTMLAnchorElement | null) => {
      anchorRef.current = node;
      let refCleanup: (() => void) | undefined;
      if (typeof ref === 'function') {
        const result = ref(node);
        if (typeof result === 'function') {
          refCleanup = result;
        }
      } else if (ref && 'current' in ref) {
        (ref as React.MutableRefObject<HTMLAnchorElement | null>).current = node;
      }
      return () => {
        anchorRef.current = null;
        if (typeof refCleanup === 'function') {
          refCleanup();
        } else if (typeof ref === 'function') {
          ref(null);
        } else if (ref && 'current' in ref) {
          (ref as React.MutableRefObject<HTMLAnchorElement | null>).current = null;
        }
      };
    },
    [ref],
  );

  const executePrefetch = useCallback(
    async (trigger: 'viewport' | 'intent') => {
      if (!manifest || isCurrentRoute || isExternal || isNonHttp) {
        return;
      }
      const matched = manifest.match(targetPath);
      if (!matched) {
        return;
      }

      const prefetchStartTime = typeof performance !== 'undefined' ? performance.now() : 0;
      const activeLayoutChunks = new Set(manifest.match(pathnameRef.current)?.layoutChunks ?? []);
      const targetLayoutChunks = new Set(matched.layoutChunks ?? []);
      const prefetchableChunks = (matched.chunks ?? []).filter(
        (chunk) => !(activeLayoutChunks.has(chunk) && targetLayoutChunks.has(chunk)),
      );
      const chunksToPrefetch = prefetchableChunks.filter((chunk) => !loadedChunks.has(chunk));
      const initialChunkGroups = partitionChunks(chunksToPrefetch, undefined, {
        recordLoaded: false,
      });
      let chunkDuration = 0;
      const prefetchTasks: Promise<unknown>[] = [];

      const allRouteChunksLoaded = prefetchableChunks.length > 0 && chunksToPrefetch.length === 0;
      const alreadyPreloadedOnViewport =
        prefetchableChunks.length === 0 && preloadedOnViewportRef.current === targetPath;
      const shouldPreloadChunk =
        Boolean(matched.preloadChunk) && !(allRouteChunksLoaded || alreadyPreloadedOnViewport);

      let preloadChunkTask: Promise<void> | undefined;
      if (shouldPreloadChunk) {
        preloadChunkTask = (async () => {
          const cStart = typeof performance !== 'undefined' ? performance.now() : 0;
          try {
            await matched.preloadChunk?.();
            for (const chunk of chunksToPrefetch) {
              loadedChunks.add(chunk);
            }
            if (prefetchableChunks.length === 0) {
              preloadedOnViewportRef.current = targetPath;
            }
          } catch {}
          chunkDuration = typeof performance !== 'undefined' ? performance.now() - cStart : 0;
        })();
        prefetchTasks.push(preloadChunkTask);
      }

      const prefetchedLoaders: Array<{
        loader: unknown;
        resolvedArgs: unknown;
        preStatus: DebugLoaderStatus;
        durationMs: number;
      }> = [];

      const zeroStaleMap = cacheContext ? getZeroStalePrefetchMap(cacheContext.cache) : undefined;
      const loaderTasks: Promise<void>[] = [];
      const seenPrefetchKeys = new Set<string>();
      const targetSearchParams = new URLSearchParams(targetQuery);

      const enqueueLoaderPrefetch = (
        loader: AnyServerLoader | { id: string; scope?: string; options?: Record<string, unknown> },
        resolvedArgs: unknown,
      ): void => {
        if (!cacheContext || !loader?.id) {
          return;
        }
        const loaderKey = cacheContext.cache.getMemoizedKey(loader.id, resolvedArgs);
        if (seenPrefetchKeys.has(loaderKey)) {
          return;
        }
        seenPrefetchKeys.add(loaderKey);

        const loaderOptions = loader.options as { scope?: string; staleTime?: number } | undefined;
        const scope = (loader as { scope?: string }).scope ?? loaderOptions?.scope ?? 'private';
        let shouldPrefetch = false;
        if (trigger === 'viewport') {
          if (prefetch === 'all' || (prefetch === 'public' && scope === 'public')) {
            shouldPrefetch = true;
          }
        } else if (prefetch === 'intent' || prefetch === 'all') {
          shouldPrefetch = true;
        } else if (prefetch === 'public') {
          if (scope === 'private') {
            shouldPrefetch = true;
          } else {
            const existing = cacheContext.cache.getEntry?.(loader as AnyServerLoader, resolvedArgs);
            const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
            if (existing?.status !== 'resolved' || now >= (existing.staleAt ?? 0)) {
              shouldPrefetch = true;
            }
          }
        }

        if (!shouldPrefetch) {
          return;
        }

        const staleTime = loaderOptions?.staleTime ?? 0;
        let preStatus: DebugLoaderStatus = 'MISS';
        let existingRevision = 0;
        if (cacheContext.cache.getEntry) {
          const existingEntry = cacheContext.cache.getEntry(
            loader as AnyServerLoader,
            resolvedArgs,
          );
          if (existingEntry && existingEntry.status === 'resolved') {
            existingRevision = existingEntry.snapshot.revision;
            const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
            preStatus = now >= (existingEntry.staleAt ?? 0) ? 'SWR' : 'HIT';
          }
        }
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (staleTime <= 0 && existingRevision > 0 && zeroStaleMap) {
          const recorded = zeroStaleMap.get(loaderKey);
          if (
            recorded &&
            recorded.revision === existingRevision &&
            nowMs - recorded.at < ZERO_STALE_PREFETCH_COOLDOWN_MS
          ) {
            return;
          }
        }

        const record = {
          loader,
          resolvedArgs,
          preStatus,
          durationMs: 0,
        };
        prefetchedLoaders.push(record);
        const lStart = typeof performance !== 'undefined' ? performance.now() : 0;
        const lTask = (async () => {
          try {
            await cacheContext.cache.prefetch(loader as AnyServerLoader, resolvedArgs);
            if (staleTime <= 0 && zeroStaleMap) {
              const updatedEntry = cacheContext.cache.getEntry?.(
                loader as AnyServerLoader,
                resolvedArgs,
              );
              if (updatedEntry && updatedEntry.status === 'resolved') {
                zeroStaleMap.set(loaderKey, {
                  at: typeof performance !== 'undefined' ? performance.now() : Date.now(),
                  revision: updatedEntry.snapshot.revision,
                });
              }
            }
          } catch {}
          record.durationMs =
            preStatus === 'HIT'
              ? 0.0
              : typeof performance !== 'undefined'
                ? performance.now() - lStart
                : 0;
        })();
        loaderTasks.push(lTask);
        prefetchTasks.push(lTask);
      };

      const enqueuePreloadFunction = (preloadFn: RoutePreloadFunction | undefined): void => {
        if (!cacheContext || typeof preloadFn !== 'function') {
          return;
        }
        try {
          const items = preloadFn({
            params: matched.params,
            searchParams: targetSearchParams,
          });
          if (!Array.isArray(items)) {
            return;
          }
          for (const item of items) {
            if (item?.loader) {
              enqueueLoaderPrefetch(item.loader as unknown as AnyServerLoader, item.args);
            }
          }
        } catch {}
      };

      if (cacheContext && matched.loaders) {
        for (const loader of matched.loaders) {
          const resolvedArgs = resolveLoaderArgs(loader, matched.params, targetSearchParams);
          enqueueLoaderPrefetch(loader, resolvedArgs);
        }
      }

      const initialPreloadLoaders = matched.preloadLoaders;
      let ranInitialPreloadLoaders = false;
      if (cacheContext && typeof initialPreloadLoaders === 'function') {
        ranInitialPreloadLoaders = true;
        enqueuePreloadFunction(initialPreloadLoaders);
      } else if (cacheContext && preloadChunkTask) {
        prefetchTasks.push(
          preloadChunkTask.then(() => {
            if (!ranInitialPreloadLoaders && typeof matched.preloadLoaders === 'function') {
              ranInitialPreloadLoaders = true;
              enqueuePreloadFunction(matched.preloadLoaders);
            }
          }),
        );
      }

      if (trigger === 'intent' || prefetch === 'all') {
        prefetchTasks.push(
          (async () => {
            if (preloadChunkTask) {
              await preloadChunkTask;
            }
            if (loaderTasks.length > 0) {
              await Promise.allSettled(loaderTasks);
            }
            const routeHeads = getRouteHeads(matched);
            if (routeHeads.length === 0) {
              return;
            }
            try {
              const targetSearchParams = new URLSearchParams(targetQuery);
              const metas: HeadMetadata[] = [];
              for (const head of routeHeads) {
                let headData: unknown;
                if (head.loader && cacheContext) {
                  const headArgs = head.getArgs
                    ? head.getArgs({ params: matched.params, searchParams: targetSearchParams })
                    : matched.params;
                  headData = cacheContext.cache.getData(head.loader, headArgs);
                  if (headData === undefined) {
                    return;
                  }
                }
                metas.push(
                  await head.resolve({
                    data: headData,
                    params: matched.params,
                    searchParams: targetSearchParams,
                  }),
                );
              }
              const merged = mergeHeadMetadata(metas);
              if (merged.preloadImages) {
                for (const imgUrl of merged.preloadImages) {
                  if (typeof imgUrl === 'string' && isSafeUrlScheme(imgUrl)) {
                    preload(imgUrl, { as: 'image' });
                  }
                }
              }
            } catch {
              return;
            }
          })(),
        );
      }

      if (prefetchTasks.length > 0) {
        await Promise.allSettled(prefetchTasks);
      }

      if (
        typeof import.meta !== 'undefined' &&
        (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true
      ) {
        const totalDuration =
          typeof performance !== 'undefined' ? performance.now() - prefetchStartTime : 0;
        const chunkGroups = initialChunkGroups.map((g) =>
          g.status === 'MISS' ? { ...g, durationMs: chunkDuration } : g,
        );
        const finalLoaders: DebugLoaderLogEntry[] = [];
        if (cacheContext) {
          for (const item of prefetchedLoaders) {
            finalLoaders.push(
              createLoaderDebugEntry(
                item.loader,
                item.resolvedArgs,
                cacheContext,
                item.preStatus,
                item.durationMs,
              ),
            );
          }
        }

        if (chunkGroups.length > 0 || finalLoaders.length > 0) {
          emitClientDebugEvent({
            kind: 'client',
            type: 'Prefetch',
            trigger,
            path: to,
            durationMs: totalDuration,
            chunks: chunkGroups.length > 0 ? chunkGroups : undefined,
            loaders: finalLoaders.length > 0 ? finalLoaders : undefined,
          });
        }
      }
    },
    [
      manifest,
      cacheContext,
      to,
      prefetch,
      isCurrentRoute,
      isExternal,
      isNonHttp,
      targetPath,
      targetQuery,
    ],
  );

  useEffect(() => {
    const el = anchorRef.current;
    if (
      isCurrentRoute ||
      !el ||
      prefetch === 'none' ||
      prefetch === 'intent' ||
      typeof window === 'undefined' ||
      !('IntersectionObserver' in window)
    ) {
      return;
    }

    const observer = getSharedIntersectionObserver();
    sharedIoCallbacks.set(el, () => {
      void defaultPrefetchQueue.enqueue(() => executePrefetch('viewport'), `viewport:${to}`);
    });
    observer.observe(el);
    return () => {
      sharedIoCallbacks.delete(el);
      observer.unobserve(el);
    };
  }, [to, prefetch, executePrefetch, isCurrentRoute]);

  const handleMouseEnter = (event: MouseEvent<HTMLAnchorElement>) => {
    onMouseEnter?.(event);
    if (!isCurrentRoute && (prefetch === 'intent' || prefetch === 'public' || prefetch === 'all')) {
      void defaultPrefetchQueue.enqueue(() => executePrefetch('intent'), `intent:${to}`);
    }
  };

  const handleTouchStart = (event: React.TouchEvent<HTMLAnchorElement>) => {
    onTouchStart?.(event);
    if (!isCurrentRoute && (prefetch === 'intent' || prefetch === 'public' || prefetch === 'all')) {
      void defaultPrefetchQueue.enqueue(() => executePrefetch('intent'), `intent:${to}`);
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
      restProps.download ||
      (target && target !== '_self') ||
      isNonHttp ||
      isExternal ||
      (isSamePathAndQuery && Boolean(targetHash))
    ) {
      return;
    }

    event.preventDefault();

    if (isReloadRequired()) {
      if (!isSafeUrlScheme(to)) {
        return;
      }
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

export type { NavigationBlocker };

/**
 * Intercepts CSR route transitions and browser tab unloads while `shouldBlock` evaluates truthy.
 */
export function useBlocker(
  shouldBlock: boolean | ((nextTo: string) => boolean),
): NavigationBlocker {
  const { navigate, registerBlocker } = useRouter();
  const [blockedState, setBlockedState] = useState<{ location: string; replace?: boolean } | null>(
    null,
  );
  const shouldBlockRef = useRef(shouldBlock);
  shouldBlockRef.current = shouldBlock;

  useEffect(() => {
    if (!registerBlocker) {
      return;
    }
    return registerBlocker((nextTo: string, opts?: { replace?: boolean }) => {
      const active =
        typeof shouldBlockRef.current === 'function'
          ? shouldBlockRef.current(nextTo)
          : shouldBlockRef.current;
      if (active) {
        setBlockedState({ location: nextTo, replace: opts?.replace });
        return true;
      }
      return false;
    });
  }, [registerBlocker]);

  useEffect(() => {
    if (typeof window === 'undefined' || !shouldBlock) {
      return;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const active =
        typeof shouldBlockRef.current === 'function'
          ? shouldBlockRef.current('')
          : shouldBlockRef.current;
      if (active) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [shouldBlock]);

  const reset = useCallback(() => {
    setBlockedState(null);
  }, []);

  const proceed = useCallback(() => {
    const target = blockedState;
    setBlockedState(null);
    if (target !== null) {
      navigate(target.location, { replace: target.replace, bypassBlocker: true });
    }
  }, [blockedState, navigate]);

  return {
    state: blockedState !== null ? 'blocked' : 'unblocked',
    nextLocation: blockedState?.location,
    proceed,
    reset,
  };
}
