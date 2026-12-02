import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DataCache, LoaderClientProxy } from '../../types';
import { createDataCache } from '../cache/data-cache';
import { DataCacheContext, type DataCacheContextValue } from './context';

export interface DataCacheProviderProps {
  cache?: DataCache;
  initialData?: Record<
    string,
    {
      data: unknown;
      etag?: string;
      tags?: string[];
      scope?: 'public' | 'private';
      serverRemainingTtlMs?: number;
      serverStaleTime?: number;
      staleTime?: number;
    }
  >;
  children?: React.ReactNode;
}

export function DataCacheProvider(props: DataCacheProviderProps): React.JSX.Element {
  const [fallbackCache] = useState(() => (props.cache ? undefined : createDataCache()));
  const defaultCache = props.cache ?? (fallbackCache as DataCache);
  const hydratedInitialRef = useRef(false);
  if (!hydratedInitialRef.current && props.initialData) {
    hydratedInitialRef.current = true;
    for (const [key, entry] of Object.entries(props.initialData)) {
      defaultCache.setEntryData(key, entry.data, {
        etag: entry.etag,
        tags: entry.tags,
        scope: entry.scope,
        serverRemainingTtlMs: entry.serverRemainingTtlMs ?? entry.serverStaleTime,
        staleTime: entry.staleTime,
        hydrated: true,
      });
    }
  }
  const activeLoadersMap = useRef<
    Map<
      string,
      {
        loaderId: string;
        args: unknown;
        key: string;
        loader?: LoaderClientProxy<unknown, unknown>;
        count: number;
      }
    >
  >(new Map());

  const registerActiveLoader = useCallback(
    (loaderId: string, args: unknown, loader?: LoaderClientProxy<unknown, unknown>) => {
      const key = defaultCache.getMemoizedKey(loaderId, args);
      const existing = activeLoadersMap.current.get(key);
      if (existing) {
        existing.count += 1;
        if (loader) {
          existing.loader = loader;
        }
      } else {
        activeLoadersMap.current.set(key, { loaderId, args, key, loader, count: 1 });
      }
      return () => {
        const entry = activeLoadersMap.current.get(key);
        if (!entry) {
          return;
        }
        entry.count -= 1;
        if (entry.count <= 0) {
          activeLoadersMap.current.delete(key);
        }
      };
    },
    [defaultCache],
  );

  const getActiveLoaders = useCallback(() => {
    return Array.from(activeLoadersMap.current.values())
      .slice(0, 20)
      .map(({ loaderId, args, key, loader }) => ({ loaderId, args, key, loader }));
  }, []);

  useEffect(() => {
    let broadcast: BroadcastChannel | null = null;
    let isApplyingRemote = false;

    const applyRemoteScope = (nextScope: string | undefined) => {
      if (nextScope === undefined || nextScope === defaultCache.getUserScope()) {
        return;
      }
      isApplyingRemote = true;
      try {
        defaultCache.clearPrivateCache(nextScope);
      } finally {
        isApplyingRemote = false;
      }
    };

    if (typeof BroadcastChannel !== 'undefined') {
      broadcast = new BroadcastChannel('__reknew_auth__');
      broadcast.onmessage = (event: MessageEvent) => {
        if (event.data?.type === 'auth:change') {
          applyRemoteScope(event.data.userScope);
        }
      };
    }

    function onStorage(event: StorageEvent) {
      if (event.key === '__reknew_auth__' && event.newValue) {
        try {
          const parsed = JSON.parse(event.newValue) as { userScope?: string };
          applyRemoteScope(parsed.userScope);
        } catch {}
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage);
    }

    const unsubscribeScope = defaultCache.subscribeUserScope?.((newScope, prevScope) => {
      if (isApplyingRemote || newScope === prevScope) {
        return;
      }
      if (broadcast) {
        broadcast.postMessage({ type: 'auth:change', userScope: newScope });
      } else if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(
            '__reknew_auth__',
            JSON.stringify({ userScope: newScope, ts: Date.now() }),
          );
        } catch {}
      }
    });

    return () => {
      unsubscribeScope?.();
      broadcast?.close();
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
      }
    };
  }, [defaultCache]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    function onVisibilityChange() {
      if (typeof document === 'undefined') {
        return;
      }
      if (document.visibilityState === 'hidden') {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      if (document.visibilityState === 'visible') {
        if (timer) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {
          defaultCache.clearInitialRevalidateSkips();
          for (const item of activeLoadersMap.current.values()) {
            if (item.loader && item.loader.options.revalidateOnFocus !== false) {
              defaultCache.checkAndRevalidateIfStale(item.loader, item.args, item.key);
            }
          }
        }, 300);
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      if (timer) {
        clearTimeout(timer);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [defaultCache]);

  const value = useMemo<DataCacheContextValue>(() => {
    return {
      cache: defaultCache,
      registerActiveLoader,
      getActiveLoaders,
    };
  }, [defaultCache, registerActiveLoader, getActiveLoaders]);

  return <DataCacheContext value={value}>{props.children}</DataCacheContext>;
}
