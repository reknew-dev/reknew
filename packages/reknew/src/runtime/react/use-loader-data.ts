import {
  use,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { ClientLoaderMeta, LoaderClientProxy } from '../../types';
import { DataCacheContext } from './context';
import { useCache } from './use-cache';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function isControlEnvelope(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const envelopeType = (value as Record<string, unknown>).$type;
  return envelopeType === 'redirect' || envelopeType === 'notFound' || envelopeType === 'error';
}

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
  const argsRef = useRef(args);
  argsRef.current = args;

  const suspendedPromiseRef = useRef<{ key: string; promise: Promise<TData> } | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (!cacheKey) {
      return;
    }
    return context?.registerActiveLoader(
      loader.id,
      argsRef.current,
      loader as unknown as LoaderClientProxy<unknown, unknown>,
    );
  }, [context, loader, cacheKey]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => cache.subscribeKey(cacheKey, onStoreChange),
    [cache, cacheKey],
  );

  const getSnapshot = useCallback(() => cache.getSnapshot<TData>(cacheKey), [cache, cacheKey]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    cache.checkAndRevalidateIfStale(loader, argsRef.current, cacheKey);
  }, [cache, loader, cacheKey]);

  if (snapshot.status === 'resolved') {
    if (suspendedPromiseRef.current?.key === cacheKey) {
      const activePromise = suspendedPromiseRef.current.promise as Promise<TData> & {
        status?: string;
        value?: TData;
      };
      suspendedPromiseRef.current = null;
      if (activePromise.status === 'fulfilled') {
        use(activePromise as Promise<TData>);
      }
    }
    if (isControlEnvelope(snapshot.data)) {
      throw snapshot.data;
    }
    return snapshot.data as TData;
  }

  if (snapshot.status === 'error') {
    if (suspendedPromiseRef.current?.key === cacheKey) {
      suspendedPromiseRef.current = null;
    }
    throw snapshot.error;
  }

  const promise = cache.getOrCreatePromise<TData>(loader, argsRef.current, cacheKey);
  suspendedPromiseRef.current = { key: cacheKey, promise };
  const resolvedData = use(promise);
  if (isControlEnvelope(resolvedData)) {
    suspendedPromiseRef.current = null;
    throw resolvedData;
  }
  return resolvedData;
}

export const __useLoaderData = useLoaderData;
