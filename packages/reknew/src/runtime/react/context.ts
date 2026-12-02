import type { Context } from 'react';
import { createContext } from 'react';
import type { DataCache, LoaderClientProxy } from '../../types';

export interface DataCacheContextValue {
  cache: DataCache;
  registerActiveLoader: (
    loaderId: string,
    args: unknown,
    loader?: LoaderClientProxy<unknown, unknown>,
  ) => () => void;
  getActiveLoaders: () => Array<{
    loaderId: string;
    args: unknown;
    key?: string;
    loader?: LoaderClientProxy<unknown, unknown>;
  }>;
}

const DATA_CACHE_CONTEXT_SYMBOL = Symbol.for('reknew.DataCacheContext');
const globalRegistry = globalThis as unknown as Record<
  symbol,
  Context<DataCacheContextValue | null> | undefined
>;

function getOrCreateDataCacheContext(): Context<DataCacheContextValue | null> {
  const existing = globalRegistry[DATA_CACHE_CONTEXT_SYMBOL];
  if (existing) {
    return existing;
  }
  const created = createContext<DataCacheContextValue | null>(null);
  globalRegistry[DATA_CACHE_CONTEXT_SYMBOL] = created;
  return created;
}

export const DataCacheContext: Context<DataCacheContextValue | null> =
  getOrCreateDataCacheContext();
