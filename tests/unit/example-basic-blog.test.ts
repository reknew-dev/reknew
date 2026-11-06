import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  generateRouteManifest,
  matchRoute,
  scanRouteTree,
} from '../../packages/reknew/src/compiler/manifest-generator';

describe('examples/basic-blog verification', () => {
  const projectRoot = resolve(__dirname, '../../examples/basic-blog');
  const appDir = resolve(projectRoot, 'app');

  it('scans the basic-blog route tree with layout, page, and dynamic postId routes', () => {
    const routes = scanRouteTree(appDir, projectRoot);
    expect(routes.length).toBeGreaterThanOrEqual(2);

    const rootRoute = routes.find((r) => r.path === '/');
    expect(rootRoute).toBeDefined();
    expect(rootRoute?.pageFile).toBe('app/page.tsx');
    expect(rootRoute?.layoutFiles).toContain('app/layout.tsx');
    expect(rootRoute?.loadingFile).toBe('app/loading.tsx');
    expect(rootRoute?.notFoundFile).toBe('app/not-found.tsx');
    expect(rootRoute?.errorFile).toBe('app/error.tsx');

    const postDetailRoute = routes.find((r) => r.path.startsWith('/posts/'));
    expect(postDetailRoute).toBeDefined();
    expect(postDetailRoute?.paramNames).toEqual(['postId']);
    expect(postDetailRoute?.pageFile).toBe('app/posts/[postId]/page.tsx');
  });

  it('generates a compiled manifest and matches dynamic blog posts', () => {
    const manifest = generateRouteManifest(appDir, projectRoot);
    expect(manifest.routes.length).toBeGreaterThanOrEqual(2);

    const matchHome = matchRoute(manifest, '/');
    expect(matchHome).not.toBeNull();
    expect(matchHome?.route.path).toBe('/');

    const matchPost = matchRoute(manifest, '/posts/42');
    expect(matchPost).not.toBeNull();
    expect(matchPost?.params).toEqual({ postId: '42' });
  });
});
