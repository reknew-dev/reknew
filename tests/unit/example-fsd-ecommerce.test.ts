import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  generateRouteManifest,
  matchRoute,
  scanRouteTree,
} from '../../packages/reknew/src/compiler/manifest-generator';

describe('examples/fsd-ecommerce verification', () => {
  const projectRoot = resolve(__dirname, '../../examples/fsd-ecommerce');
  const appDir = resolve(projectRoot, 'app');

  it('scans only the app/ directory and strictly excludes src/ FSD slices', () => {
    const routes = scanRouteTree(appDir, projectRoot);
    expect(routes.length).toBeGreaterThanOrEqual(2);

    const rootRoute = routes.find((r) => r.path === '/');
    expect(rootRoute).toBeDefined();
    expect(rootRoute?.pageFile).toBe('app/page.tsx');
    expect(rootRoute?.layoutFiles).toContain('app/layout.tsx');

    const cartRoute = routes.find((r) => r.path === '/cart');
    expect(cartRoute).toBeDefined();
    expect(cartRoute?.pageFile).toBe('app/cart/page.tsx');

    const fsdLeak = routes.some((r) => r.pageFile.startsWith('src/'));
    expect(fsdLeak).toBe(false);
  });

  it('generates route manifest and matches home and cart routes', () => {
    const manifest = generateRouteManifest(appDir, projectRoot);
    expect(manifest.routes.length).toBeGreaterThanOrEqual(2);

    const matchHome = matchRoute(manifest, '/');
    expect(matchHome).not.toBeNull();
    expect(matchHome?.route.path).toBe('/');
    expect(matchHome?.route.hoistedLoaders.some((l) => l.loaderName === 'productListLoader')).toBe(
      true,
    );

    const matchCart = matchRoute(manifest, '/cart');
    expect(matchCart).not.toBeNull();
    expect(matchCart?.route.path).toBe('/cart');
    expect(matchCart?.route.hoistedLoaders.some((l) => l.loaderName === 'cartLoader')).toBe(true);
    expect(matchCart?.route.hoistedLoaders.some((l) => l.loaderName === 'userProfileLoader')).toBe(
      true,
    );
  });
});
