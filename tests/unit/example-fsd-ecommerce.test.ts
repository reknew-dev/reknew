import { resolve } from 'node:path';
import type React from 'react';
import { describe, expect, it } from 'vitest';
import { productListLoader } from '../../examples/fsd-ecommerce/src/entities/product/model/product.server';
import { userProfileLoader } from '../../examples/fsd-ecommerce/src/entities/user/model/user.server';
import { ProductListPage } from '../../examples/fsd-ecommerce/src/pages/product-list/ui/ProductListPage';
import {
  generateRouteManifest,
  matchRoute,
  scanRouteTree,
} from '../../packages/reknew/src/compiler/manifest-generator';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { AnyServerLoader, RouteManifest } from '../../packages/reknew/src/types';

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

  it('serves home page via PPR static shell streaming with Suspense boundary', async () => {
    const memoryCache = createServerMemoryCache();
    const manifest: RouteManifest = {
      routes: [
        {
          id: 'home',
          pattern: '/',
          component: ProductListPage as React.ComponentType<Record<string, unknown>>,
          loaders: [
            productListLoader as unknown as AnyServerLoader,
            userProfileLoader as unknown as AnyServerLoader,
          ],
        },
      ],
      match(pathname: string) {
        if (pathname === '/') {
          const route = this.routes[0];
          if (route) {
            return { ...route, params: {} };
          }
        }
        return null;
      },
    };

    const res = await handleSsr(new Request('https://example.com/'), {
      manifest,
      serverMemoryCache: memoryCache,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('X-Reknew-Shell')).toBe('1');

    const html = await res.text();
    expect(html).toContain('Featured Products');
    expect(html).toContain('Reknew Mechanical Keyboard');
    expect(html).toContain('Loading user profile...');
    expect(html).toContain('window.__REKNEW_PUSH__');
    expect(html).toContain('Antigravity User');

    const shell = await memoryCache.get('shell:/');
    expect(shell).not.toBeNull();
    expect(shell?.jsonPayload).toContain('Loading user profile...');
    expect(shell?.jsonPayload).toContain('Reknew Mechanical Keyboard');
    expect(shell?.jsonPayload).not.toContain('Antigravity User');
    expect(shell?.tags).toEqual(['products-list']);
  });
});
