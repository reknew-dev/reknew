import { use, useCallback, useContext, useEffect, useSyncExternalStore } from 'react';
import type { ClientLoaderMeta, LoaderClientProxy } from '../../types';
import { DataCacheContext } from './context';
import { useCache } from './use-cache';

export function __createLoaderProxy<TArgs, TData>(
  id: string,
  options: ClientLoaderMeta,
): LoaderClientProxy<TArgs, TData> {
  const proxy: LoaderClientProxy<TArgs, TData> = {
    id,
    options,
    read(args: TArgs): TData {
      // biome-ignore lint/correctness/useHookAtTopLevel: read() is an internal proxy method invoked inside render
      return useLoaderData(proxy, args);
    },
  };
  return proxy;
}

export function useLoaderData<TArgs, TData>(
  loader: LoaderClientProxy<TArgs, TData>,
  args: TArgs,
): TData {
  const cache = useCache();
  const context = useContext(DataCacheContext);
  const cacheKey = cache.getMemoizedKey(loader.id, args);

  useEffect(() => {
    return context?.registerActiveLoader(
      loader.id,
      args,
      loader as unknown as LoaderClientProxy<unknown, unknown>,
    );
  }, [context, loader, args]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => cache.subscribeKey(cacheKey, onStoreChange),
    [cache, cacheKey],
  );

  const getSnapshot = useCallback(() => cache.getSnapshot<TData>(cacheKey), [cache, cacheKey]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    cache.checkAndRevalidateIfStale(loader, args, cacheKey);
  }, [cache, loader, cacheKey, args]);

  if (snapshot.status === 'resolved') {
    return snapshot.data as TData;
  }

  if (snapshot.status === 'error') {
    throw snapshot.error;
  }

  const promise = cache.getOrCreatePromise<TData>(loader, args, cacheKey);
  return use(promise);
}

export const __useLoaderData = useLoaderData;
