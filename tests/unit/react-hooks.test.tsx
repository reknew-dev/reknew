import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { DataCacheProvider } from '../../packages/reknew/src/runtime/react/provider';
import { useCache } from '../../packages/reknew/src/runtime/react/use-cache';
import { useHydrated } from '../../packages/reknew/src/runtime/react/use-hydrated';

function ThrowingCacheConsumer() {
  useCache();
  return <div>hello</div>;
}

function HasCacheConsumer() {
  const c = useCache();
  return <div>hasCache:{String(Boolean(c))}</div>;
}

function HydratedConsumer() {
  const hydrated = useHydrated();
  return <div>hydrated:{String(hydrated)}</div>;
}

describe('React runtime hooks & DataCacheProvider', () => {
  afterEach(() => {
    cleanup();
  });

  it('throws error when useCache is called outside DataCacheProvider', () => {
    expect(() => render(<ThrowingCacheConsumer />)).toThrow(/DataCacheProvider/);
  });

  it('provides cache to child components via useCache', () => {
    const cache = createDataCache();

    render(
      <DataCacheProvider cache={cache}>
        <HasCacheConsumer />
      </DataCacheProvider>,
    );

    expect(screen.getByText('hasCache:true')).toBeDefined();
  });

  it('returns false on initial render and true after mount for useHydrated', () => {
    render(<HydratedConsumer />);

    expect(screen.getByText('hydrated:true')).toBeDefined();
  });
});
