import { createContext } from 'react';
import type { DataCache } from '../../types';

export interface DataCacheContextValue {
  cache: DataCache;
  registerActiveLoader: (loaderId: string, args: unknown) => () => void;
  getActiveLoaders: () => Array<{ loaderId: string; args: unknown }>;
}

export const DataCacheContext = createContext<DataCacheContextValue | null>(null);
