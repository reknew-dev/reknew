import { useContext } from 'react';
import type { DataCache } from '../../types';
import { DataCacheContext } from './context';

export function useCache(): DataCache {
  const context = useContext(DataCacheContext);
  if (!context) {
    throw new Error('useCache must be used within a DataCacheProvider');
  }
  return context.cache;
}
