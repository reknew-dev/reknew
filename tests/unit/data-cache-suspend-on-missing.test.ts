import { describe, expect, it } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import type { LoaderClientProxy } from '../../packages/reknew/src/types';

describe('DataCache suspendOnMissing option', () => {
  const dummyLoader: LoaderClientProxy<Record<string, unknown>, { count: number }> = {
    id: 'dummyLoader',
    options: { scope: 'private', staleTime: 0, gcTime: 300_000 },
    read() {
      return { count: 0 };
    },
  };

  it('returns pending promise when suspendOnMissing is true and entry is missing', () => {
    const cache = createDataCache({ suspendOnMissing: true });
    const promise = cache.getOrCreatePromise(dummyLoader, {}, 'dummyLoader:{}');

    expect(promise).toBeInstanceOf(Promise);
    expect((promise as Promise<unknown> & { status?: string }).status).toBe('pending');
  });

  it('returns resolved data snapshot when entry exists in cache', () => {
    const cache = createDataCache({ suspendOnMissing: true });
    cache.setEntryData('dummyLoader:{}', { count: 42 });

    const snapshot = cache.getSnapshot<{ count: number }>('dummyLoader:{}');
    expect(snapshot.status).toBe('resolved');
    expect(snapshot.data?.count).toBe(42);
  });
});
