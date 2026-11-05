import type { ReactNode } from 'react';
import type { DataCache } from '../../types';

export interface DataCacheProviderProps {
  cache?: DataCache;
  children: ReactNode;
}

export function DataCacheProvider(props: DataCacheProviderProps) {
  return props.children;
}
