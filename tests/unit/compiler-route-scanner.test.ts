import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  generateRouteManifest,
  matchRoute,
  scanRouteTree,
} from '../../packages/reknew/src/compiler/manifest-generator';

describe('Route scanner (app/ exclusively)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = join(tmpdir(), `reknew-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('scans only app/ and completely ignores src/ directory', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(srcDir, 'app'), { recursive: true });
    mkdirSync(join(srcDir, 'pages'), { recursive: true });

    writeFileSync(join(appDir, 'layout.tsx'), 'export default function RootLayout() {}');
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');
    writeFileSync(join(appDir, 'loading.tsx'), 'export default function RootLoading() {}');
    writeFileSync(join(appDir, 'error.tsx'), 'export default function RootError() {}');
    writeFileSync(join(appDir, 'not-found.tsx'), 'export default function RootNotFound() {}');

    writeFileSync(join(srcDir, 'app', 'provider.tsx'), 'export const AppProvider = () => null;');
    writeFileSync(join(srcDir, 'pages', 'page.tsx'), 'export default function IgnoredPage() {}');

    const routes = scanRouteTree(appDir, tempDir);

    expect(routes).toHaveLength(1);
    expect(routes[0]).toEqual({
      id: 'root',
      path: '/',
      pageFile: 'app/page.tsx',
      layoutFiles: ['app/layout.tsx'],
      loadingFile: 'app/loading.tsx',
      errorFile: 'app/error.tsx',
      notFoundFile: 'app/not-found.tsx',
      paramNames: [],
      isCatchAll: false,
    });
  });

  it('resolves dynamic segments, catch-alls, route groups, and nested layouts', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', '[postId]'), { recursive: true });
    mkdirSync(join(appDir, 'blog', '[...slug]'), { recursive: true });
    mkdirSync(join(appDir, '(marketing)', 'about'), { recursive: true });

    writeFileSync(join(appDir, 'layout.tsx'), 'export default function RootLayout() {}');
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');

    writeFileSync(join(appDir, 'posts', 'layout.tsx'), 'export default function PostsLayout() {}');
    writeFileSync(join(appDir, 'posts', 'page.tsx'), 'export default function PostsPage() {}');
    writeFileSync(
      join(appDir, 'posts', '[postId]', 'page.tsx'),
      'export default function PostDetailPage() {}',
    );
    writeFileSync(
      join(appDir, 'posts', '[postId]', 'loading.tsx'),
      'export default function PostLoading() {}',
    );

    writeFileSync(
      join(appDir, 'blog', '[...slug]', 'page.tsx'),
      'export default function BlogCatchAll() {}',
    );

    writeFileSync(
      join(appDir, '(marketing)', 'about', 'page.tsx'),
      'export default function AboutPage() {}',
    );

    const routes = scanRouteTree(appDir, tempDir);

    const paths = routes.map((r) => r.path);
    expect(paths).toContain('/');
    expect(paths).toContain('/posts');
    expect(paths).toContain('/posts/:postId');
    expect(paths).toContain('/blog/*slug');
    expect(paths).toContain('/about');

    const postDetail = routes.find((r) => r.path === '/posts/:postId');
    expect(postDetail).toBeDefined();
    expect(postDetail?.layoutFiles).toEqual(['app/layout.tsx', 'app/posts/layout.tsx']);
    expect(postDetail?.loadingFile).toBe('app/posts/[postId]/loading.tsx');
    expect(postDetail?.paramNames).toEqual(['postId']);

    const blogCatchAll = routes.find((r) => r.path === '/blog/*slug');
    expect(blogCatchAll?.isCatchAll).toBe(true);
    expect(blogCatchAll?.paramNames).toEqual(['slug']);

    const about = routes.find((r) => r.path === '/about');
    expect(about?.pageFile).toBe('app/(marketing)/about/page.tsx');
  });

  it('sorts routes segment-by-segment (static > dynamic > catch-all) so /posts/:id precedes /:a/settings', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', 'settings'), { recursive: true });
    mkdirSync(join(appDir, 'posts', '[id]'), { recursive: true });
    mkdirSync(join(appDir, '[a]', 'settings'), { recursive: true });

    writeFileSync(
      join(appDir, 'posts', 'settings', 'page.tsx'),
      'export default function PostsSettings() {}',
    );
    writeFileSync(
      join(appDir, 'posts', '[id]', 'page.tsx'),
      'export default function PostDetail() {}',
    );
    writeFileSync(
      join(appDir, '[a]', 'settings', 'page.tsx'),
      'export default function DynamicSettings() {}',
    );

    const routes = scanRouteTree(appDir, tempDir);
    expect(routes.map((r) => r.path)).toEqual(['/posts/settings', '/posts/:id', '/:a/settings']);

    const manifest = generateRouteManifest(appDir, tempDir);
    expect(matchRoute(manifest, '/posts/settings')?.route.path).toBe('/posts/settings');
    expect(matchRoute(manifest, '/posts/1')?.route.path).toBe('/posts/:id');
    expect(matchRoute(manifest, '/users/settings')?.route.path).toBe('/:a/settings');
  });

  it('escapes regex metacharacters in static segments so dots do not act as wildcards', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'api', 'v1.0', 'status'), { recursive: true });
    writeFileSync(
      join(appDir, 'api', 'v1.0', 'status', 'page.tsx'),
      'export default function ApiStatus() {}',
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    expect(matchRoute(manifest, '/api/v1.0/status')?.route.path).toBe('/api/v1.0/status');
    expect(matchRoute(manifest, '/api/v1X0/status')).toBeNull();
  });

  it('orders longer nested catch-all routes before shorter catch-all routes and avoids capturing trailing slashes', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', '[...slug]', 'edit'), { recursive: true });
    writeFileSync(
      join(appDir, 'posts', '[...slug]', 'page.tsx'),
      'export default function CatchAllPost() {}',
    );
    writeFileSync(
      join(appDir, 'posts', '[...slug]', 'edit', 'page.tsx'),
      'export default function CatchAllPostEdit() {}',
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const editMatch = matchRoute(manifest, '/posts/a/b/edit');
    expect(editMatch?.route.path).toBe('/posts/*slug/edit');

    const catchAllWithTrailingSlash = matchRoute(manifest, '/posts/a/b/');
    expect(catchAllWithTrailingSlash?.route.path).toBe('/posts/*slug');
    expect(catchAllWithTrailingSlash?.params.slug).toBe('a/b');
  });
});
