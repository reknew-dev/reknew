import type React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { DataCache } from '../../types';
import { createDataCache } from '../cache/data-cache';
import { DataCacheContext, type DataCacheContextValue } from './context';

export interface DataCacheProviderProps {
  cache?: DataCache;
  initialData?: Record<string, { data: unknown; etag?: string; tags?: string[] }>;
  children?: React.ReactNode;
}

export function DataCacheProvider(props: DataCacheProviderProps): React.JSX.Element {
  const defaultCache = useMemo(() => {
    if (props.cache) {
      return props.cache;
    }
    const cache = createDataCache();
    if (props.initialData) {
      for (const [key, entry] of Object.entries(props.initialData)) {
        cache.setEntryData(key, entry.data, {
          etag: entry.etag,
          tags: entry.tags,
        });
      }
    }
    return cache;
  }, [props.cache, props.initialData]);
  const activeLoadersMap = useRef<Map<string, { loaderId: string; args: unknown }>>(new Map());

  const registerActiveLoader = useCallback((loaderId: string, args: unknown) => {
    const key = `${loaderId}:${JSON.stringify(args)}`;
    activeLoadersMap.current.set(key, { loaderId, args });
    return () => {
      activeLoadersMap.current.delete(key);
    };
  }, []);

  const getActiveLoaders = useCallback(() => {
    return Array.from(activeLoadersMap.current.values()).slice(0, 10);
  }, []);

  useEffect(() => {
    let broadcast: BroadcastChannel | null = null;

    if (typeof BroadcastChannel !== 'undefined') {
      broadcast = new BroadcastChannel('__reknew_auth__');
      broadcast.onmessage = (event: MessageEvent) => {
        if (event.data?.type === 'auth:change') {
          defaultCache.clearPrivateCache(event.data.userScope);
        }
      };
    }

    function onStorage(event: StorageEvent) {
      if (event.key === '__reknew_auth__' && event.newValue) {
        try {
          const parsed = JSON.parse(event.newValue) as { userScope?: string };
          defaultCache.clearPrivateCache(parsed.userScope);
        } catch {}
      }
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage);
    }

    return () => {
      broadcast?.close();
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
      }
    };
  }, [defaultCache]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    function onVisibilityChange() {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        if (timer) {
          clearTimeout(timer);
        }
        timer = setTimeout(() => {}, 300);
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
  }, []);

  const value = useMemo<DataCacheContextValue>(() => {
    return {
      cache: defaultCache,
      registerActiveLoader,
      getActiveLoaders,
    };
  }, [defaultCache, registerActiveLoader, getActiveLoaders]);

  return <DataCacheContext value={value}>{props.children}</DataCacheContext>;
}
