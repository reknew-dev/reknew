import { createContext } from 'react';
import type { DataCache, LoaderClientProxy } from '../../types';

export interface DataCacheContextValue {
  cache: DataCache;
  registerActiveLoader: (
    loaderId: string,
    args: unknown,
    loader?: LoaderClientProxy<unknown, unknown>,
  ) => () => void;
  getActiveLoaders: () => Array<{ loaderId: string; args: unknown }>;
}

export const DataCacheContext = createContext<DataCacheContextValue | null>(null);
