import { describe, expect, it } from 'vitest';
import { reknew } from '../../packages/reknew/src/compiler/vite-plugin';

describe('virtual:reknew/routes preloadable lazy and manifest generation', () => {
  it('generates createPreloadableLazy, deduplicated wrappers, preloadChunk, and loaders wiring', () => {
    const plugin = reknew({
      root: process.cwd(),
    });

    const load = plugin.load as (id: string) => string | null;
    const routesCode = load('\0virtual:reknew/routes');

    expect(routesCode).not.toBeNull();
    expect(routesCode).toContain('function createPreloadableLazy(');
    expect(routesCode).toContain("status: 'fulfilled'");
    expect(routesCode).toContain('preloadChunk:');
    expect(routesCode).toContain('loaders:');
    expect(routesCode).toContain('head:');
    expect(routesCode).toContain('preloadChunk: r.preloadChunk');
  });
});
