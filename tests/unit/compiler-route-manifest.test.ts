import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  generateRouteManifest,
  matchRoute,
} from '../../packages/reknew/src/compiler/manifest-generator';

describe('Route Manifest generator & URL matching', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = join(
      tmpdir(),
      `reknew-manifest-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('compiles full RouteManifest with regex patterns, layout trees, and hoisted loaders', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', '[id]'), { recursive: true });

    writeFileSync(
      join(appDir, 'layout.tsx'),
      `
import { globalUserLoader } from './loaders';
export default function Layout() {
  const user = globalUserLoader.read();
  return <div>{user.name}</div>;
}
`,
    );

    writeFileSync(
      join(appDir, 'page.tsx'),
      `
export default function HomePage() {
  return <h1>Home</h1>;
}
`,
    );

    writeFileSync(
      join(appDir, 'posts', '[id]', 'page.tsx'),
      `
import { createHead } from 'reknew';
import { postDetailLoader } from './loaders';

export const head = createHead(async ({ params }) => ({
  title: 'Post ' + params.id,
}));

export default function PostPage({ params }: { params: { id: string } }) {
  const post = postDetailLoader.read({ postId: params.id });
  return <article>{post.title}</article>;
}
`,
    );

    const manifest = generateRouteManifest(appDir, tempDir);

    expect(manifest.version).toBe(1);
    expect(manifest.routes).toHaveLength(2);

    const homeRoute = manifest.routes.find((r) => r.path === '/');
    expect(homeRoute).toBeDefined();
    expect(homeRoute?.pattern).toBe('^/?$');
    expect(homeRoute?.pageFile).toBe('app/page.tsx');
    expect(homeRoute?.chunks).toEqual(['RootLayout', 'HomePage']);
    expect(homeRoute?.hoistedLoaders.some((l) => l.loaderName === 'globalUserLoader')).toBe(true);

    const postRoute = manifest.routes.find((r) => r.path === '/posts/:id');
    expect(postRoute).toBeDefined();
    expect(postRoute?.hasHead).toBe(true);
    expect(postRoute?.headChunk).toBe('app/posts/[id]/page.tsx?reknew-head');
    expect(postRoute?.componentChunks).toEqual(['app/layout.tsx', 'app/posts/[id]/page.tsx']);
    expect(postRoute?.chunks).toEqual(['RootLayout', 'PostPage']);
    expect(postRoute?.paramNames).toEqual(['id']);
    expect(postRoute?.hoistedLoaders.some((l) => l.loaderName === 'postDetailLoader')).toBe(true);
  });

  it('traverses static relative imports from app/page.tsx into src/pages/* slices to collect hoisted loaders', () => {
    const appDir = join(tempDir, 'app');
    const fsdPageDir = join(tempDir, 'src', 'pages', 'catalog', 'ui');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(fsdPageDir, { recursive: true });

    writeFileSync(
      join(fsdPageDir, 'CatalogView.tsx'),
      `
import { catalogItemsLoader } from '../../../entities/catalog.server';
export function CatalogView() {
  const items = catalogItemsLoader.read({});
  return <div>{items.length}</div>;
}
`,
    );

    writeFileSync(
      join(appDir, 'page.tsx'),
      `
import { CatalogView } from '../src/pages/catalog/ui/CatalogView';
export default function Page() {
  return <CatalogView />;
}
`,
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const homeRoute = manifest.routes.find((r) => r.path === '/');
    expect(homeRoute).toBeDefined();
    expect(homeRoute?.chunks).toEqual(['HomePage', 'CatalogView']);
    expect(homeRoute?.hoistedLoaders.some((l) => l.loaderName === 'catalogItemsLoader')).toBe(true);
  });

  it('resolves deterministic loaderId, scope, and staleTime for hoisted loaders from server modules', () => {
    const appDir = join(tempDir, 'app');
    const entitiesDir = join(tempDir, 'src', 'entities');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(entitiesDir, { recursive: true });

    writeFileSync(
      join(entitiesDir, 'article.server.ts'),
      `
import { serverLoader } from 'reknew';
export const customArticleLoader = serverLoader(async () => ({ ok: true }), {
  id: 'loader_article_custom_id',
  scope: 'public',
  staleTime: 45000,
  gcTime: 600000,
});
`,
    );

    writeFileSync(
      join(appDir, 'page.tsx'),
      `
import { customArticleLoader } from '../src/entities/article.server';
export default function Page() {
  const data = customArticleLoader.read({});
  return <div>{data.ok ? 'yes' : 'no'}</div>;
}
`,
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const homeRoute = manifest.routes.find((r) => r.path === '/');
    expect(homeRoute).toBeDefined();

    const loader = homeRoute?.hoistedLoaders.find((l) => l.loaderName === 'customArticleLoader');
    expect(loader).toBeDefined();
    expect(loader?.loaderId).toBe('loader_article_custom_id');
    expect(loader?.scope).toBe('public');
    expect(loader?.staleTime).toBe(45000);
    expect(loader?.gcTime).toBe(600000);
  });

  it('matches incoming URLs against manifest routes and extracts params', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', '[id]'), { recursive: true });
    mkdirSync(join(appDir, 'blog', '[...slug]'), { recursive: true });

    writeFileSync(join(appDir, 'page.tsx'), 'export default function Home() {}');
    writeFileSync(join(appDir, 'posts', '[id]', 'page.tsx'), 'export default function Post() {}');
    writeFileSync(
      join(appDir, 'blog', '[...slug]', 'page.tsx'),
      'export default function Blog() {}',
    );

    const manifest = generateRouteManifest(appDir, tempDir);

    const homeMatch = matchRoute(manifest, '/');
    expect(homeMatch?.route.path).toBe('/');
    expect(homeMatch?.params).toEqual({});

    const postMatch = matchRoute(manifest, '/posts/hello-world');
    expect(postMatch?.route.path).toBe('/posts/:id');
    expect(postMatch?.params).toEqual({ id: 'hello-world' });

    const blogMatch = matchRoute(manifest, '/blog/tech/react-19');
    expect(blogMatch?.route.path).toBe('/blog/*slug');
    expect(blogMatch?.params).toEqual({ slug: 'tech/react-19' });

    const unknownMatch = matchRoute(manifest, '/unknown/route/not/found');
    expect(unknownMatch).toBeNull();
  });
});
