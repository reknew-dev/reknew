import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { transformServerCode } from '../../packages/reknew/src/compiler/ast-transform';
import {
  generateRouteManifest,
  generateRoutesDeclaration,
  matchRoute,
} from '../../packages/reknew/src/compiler/manifest-generator';
import { resolveLoaderArgs } from '../../packages/reknew/src/runtime/route-args';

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
      join(appDir, 'loaders.server.ts'),
      `
import { serverLoader } from 'reknew';
export const globalUserLoader = serverLoader(async () => ({ name: 'Alice' }), { scope: 'private' });
`,
    );

    writeFileSync(
      join(appDir, 'posts', '[id]', 'loaders.server.ts'),
      `
import { serverLoader } from 'reknew';
export const postDetailLoader = serverLoader(async () => ({ title: 'Post' }), { scope: 'public' });
`,
    );

    writeFileSync(
      join(appDir, 'layout.tsx'),
      `
import { globalUserLoader } from './loaders.server';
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
import { postDetailLoader } from './loaders.server';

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
    const entitiesDir = join(tempDir, 'src', 'entities');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(fsdPageDir, { recursive: true });
    mkdirSync(entitiesDir, { recursive: true });

    writeFileSync(
      join(entitiesDir, 'catalog.server.ts'),
      `
import { serverLoader } from 'reknew';
export const catalogItemsLoader = serverLoader(async () => [], { scope: 'public' });
`,
    );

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

  it('preserves distinct multi-call hoisted loaders and tracks layoutChunks separately from page chunks', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'dashboard'), { recursive: true });

    writeFileSync(
      join(appDir, 'layout.tsx'),
      `
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <div>{children}</div>;
}
`,
    );

    writeFileSync(
      join(appDir, 'dashboard', 'layout.tsx'),
      `
export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return <section>{children}</section>;
}
`,
    );

    writeFileSync(
      join(appDir, 'dashboard', 'loaders.ts'),
      `
import { serverLoader } from 'reknew';
export const categoryLoader = serverLoader(async () => [], { scope: 'public' });
`,
    );

    writeFileSync(
      join(appDir, 'dashboard', 'page.tsx'),
      `
import { categoryLoader } from './loaders';
export default function DashboardPage() {
  const fresh = categoryLoader.read({ type: 'new' });
  const popular = categoryLoader.read({ type: 'best' });
  return <div>{fresh.length + popular.length}</div>;
}
`,
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const dashboardRoute = manifest.routes.find((r) => r.path === '/dashboard');
    expect(dashboardRoute).toBeDefined();

    const categoryCalls =
      dashboardRoute?.hoistedLoaders.filter((l) => l.loaderName === 'categoryLoader') ?? [];
    expect(categoryCalls).toHaveLength(2);
    expect(categoryCalls.map((c) => c.literalArgs)).toEqual([{ type: 'new' }, { type: 'best' }]);

    expect(dashboardRoute?.layoutChunks).toEqual(['RootLayout', 'DashboardLayout']);
    expect(dashboardRoute?.chunks).toContain('DashboardPage');
  });

  it('deduplicates hoisted loader calls when literal argument keys differ only in ordering', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'catalog'), { recursive: true });

    writeFileSync(
      join(appDir, 'catalog', 'loaders.ts'),
      `
import { serverLoader } from 'reknew';
export const filterLoader = serverLoader(async () => ({ count: 0 }), { scope: 'public' });
`,
    );

    writeFileSync(
      join(appDir, 'catalog', 'page.tsx'),
      `
import { filterLoader } from './loaders';
export default function CatalogPage() {
  const first = filterLoader.read({ b: 2, a: 1 });
  const second = filterLoader.read({ a: 1, b: 2 });
  return <div>{first.count + second.count}</div>;
}
`,
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const catalogRoute = manifest.routes.find((r) => r.path === '/catalog');
    expect(catalogRoute).toBeDefined();

    const filterCalls =
      catalogRoute?.hoistedLoaders.filter((l) => l.loaderName === 'filterLoader') ?? [];
    expect(filterCalls).toHaveLength(1);
    expect(filterCalls[0]?.literalArgs).toEqual({ b: 2, a: 1 });
  });

  it('deduplicates identical loaders imported under different aliases across layout and page by loaderId', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src', 'entities');
    mkdirSync(join(appDir, 'feed'), { recursive: true });
    mkdirSync(srcDir, { recursive: true });

    writeFileSync(
      join(srcDir, 'feed.server.ts'),
      `
import { serverLoader } from 'reknew';
const feedLoader = serverLoader(async () => ({ items: [] }), {
  id: 'loader_feed_shared',
  scope: 'public',
});
export { feedLoader };
`,
    );

    writeFileSync(
      join(appDir, 'feed', 'layout.tsx'),
      `
import { feedLoader as layoutFeedLoader } from '../../src/entities/feed.server';
export default function FeedLayout({ children }: { children: React.ReactNode }) {
  const data = layoutFeedLoader.read({});
  return <div>{data.items.length}{children}</div>;
}
`,
    );

    writeFileSync(
      join(appDir, 'feed', 'page.tsx'),
      `
import { feedLoader as pageFeedLoader } from '../../src/entities/feed.server';
export default function FeedPage() {
  const data = pageFeedLoader.read({});
  return <main>{data.items.length}</main>;
}
`,
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const feedRoute = manifest.routes.find((r) => r.path === '/feed');
    expect(feedRoute).toBeDefined();
    expect(feedRoute?.hoistedLoaders).toHaveLength(1);
    expect(feedRoute?.hoistedLoaders[0]?.loaderId).toBe('loader_feed_shared');
  });

  it('resolves deterministic loaderId and private scope for loaders declared directly inside the route file', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'account'), { recursive: true });

    writeFileSync(
      join(appDir, 'account', 'page.tsx'),
      `
import { serverLoader } from 'reknew';
export const accountSecretLoader = serverLoader(async () => ({ secret: 'ok' }), {
  scope: 'private',
  staleTime: 15000,
});
export default function AccountPage() {
  const data = accountSecretLoader.read({});
  return <div>{data.secret}</div>;
}
`,
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const accountRoute = manifest.routes.find((r) => r.path === '/account');
    expect(accountRoute).toBeDefined();
    expect(accountRoute?.hoistedLoaders).toHaveLength(1);
    expect(accountRoute?.hoistedLoaders[0]?.scope).toBe('private');
    expect(accountRoute?.hoistedLoaders[0]?.staleTime).toBe(15000);
    expect(accountRoute?.hoistedLoaders[0]?.loaderId).toMatch(/^loader_accountSecretLoader_/);
  });

  it('supports optional catch-all [[...slug]], decodes URI params, preserves :idDetail in d.ts, skips non-loader reader.read(), and detects duplicate routes', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'docs', '[[...slug]]'), { recursive: true });
    mkdirSync(join(appDir, 'items', '[id]', 'detail', '[idDetail]'), { recursive: true });

    writeFileSync(
      join(appDir, 'docs', '[[...slug]]', 'page.tsx'),
      `
export default function DocsPage() {
  const reader = { read: () => 'local' };
  return <div>{reader.read()}</div>;
}
`,
    );
    writeFileSync(
      join(appDir, 'items', '[id]', 'detail', '[idDetail]', 'page.tsx'),
      'export default function ItemDetail() { return null; }',
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const docsRoute = manifest.routes.find((r) => r.path.includes('*slug'));
    expect(docsRoute).toBeDefined();
    expect(docsRoute?.hoistedLoaders).toHaveLength(0);

    expect(matchRoute(manifest, '/docs')?.route.id).toBe(docsRoute?.id);
    expect(matchRoute(manifest, '/docs/getting%20started/intro')?.params.slug).toBe(
      'getting started/intro',
    );

    const dts = generateRoutesDeclaration(manifest.routes);
    expect(dts).toContain('slug?: string');
    expect(dts).toContain("'/items/:id/detail/:idDetail': { id: string; idDetail: string }");

    mkdirSync(join(appDir, '(g1)', 'dup'), { recursive: true });
    mkdirSync(join(appDir, '(g2)', 'dup'), { recursive: true });
    writeFileSync(
      join(appDir, '(g1)', 'dup', 'page.tsx'),
      'export default function A() { return null; }',
    );
    writeFileSync(
      join(appDir, '(g2)', 'dup', 'page.tsx'),
      'export default function B() { return null; }',
    );

    expect(() => generateRouteManifest(appDir, tempDir)).toThrow(/Duplicate route path/i);
  });

  it('ranks required catch-all routes before optional catch-all routes', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'docs', '[...req]'), { recursive: true });
    mkdirSync(join(appDir, 'docs', '[[...opt]]'), { recursive: true });

    writeFileSync(
      join(appDir, 'docs', '[...req]', 'page.tsx'),
      'export default function F() { return null; }',
    );
    writeFileSync(
      join(appDir, 'docs', '[[...opt]]', 'page.tsx'),
      'export default function G() { return null; }',
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const reqIdx = manifest.routes.findIndex((r) => r.path === '/docs/*req');
    const optIdx = manifest.routes.findIndex((r) => r.path === '/docs/*opt?');
    expect(reqIdx).toBeGreaterThan(-1);
    expect(optIdx).toBeGreaterThan(-1);
    expect(reqIdx).toBeLessThan(optIdx);
  });

  it('produces hoistedLoader loaderId matching transformServerCode relative to projectRoot', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts'), { recursive: true });
    const pageFile = join(appDir, 'posts', 'page.tsx');
    const pageCode = [
      "import { serverLoader } from 'reknew';",
      "const postLoader = serverLoader(async () => ({ title: 'Hello' }), { scope: 'public' });",
      'export default function PostsPage() {',
      '  const post = postLoader.read({});',
      '  return <h1>{post.title}</h1>;',
      '}',
    ].join('\n');
    writeFileSync(pageFile, pageCode);

    const manifest = generateRouteManifest(appDir, tempDir);
    const route = manifest.routes.find((r) => r.path === '/posts');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders).toHaveLength(1);

    const transformed = transformServerCode(pageCode, {
      id: pageFile,
      ssr: false,
      projectRoot: tempDir,
    });
    const match = transformed.code.match(/__createLoaderProxy\("(loader_postLoader_[0-9a-f]+)"/);
    expect(match?.[1]).toBeTruthy();
    expect(route?.hoistedLoaders[0]?.loaderId).toBe(match?.[1]);

    const relTransformed = transformServerCode(pageCode, {
      id: 'app/posts/page.tsx',
      ssr: false,
    });
    const relMatch = relTransformed.code.match(
      /__createLoaderProxy\("(loader_postLoader_[0-9a-f]+)"/,
    );
    expect(route?.hoistedLoaders[0]?.loaderId).toBe(relMatch?.[1]);
  });

  it('excludes external npm package .read() calls from hoistedLoaders and resolves custom path aliases', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(join(appDir, 'alias-test'), { recursive: true });
    mkdirSync(join(srcDir, 'pages'), { recursive: true });
    mkdirSync(join(srcDir, 'entities'), { recursive: true });

    writeFileSync(
      join(srcDir, 'entities', 'custom.server.ts'),
      [
        "import { serverLoader } from 'reknew/server';",
        "export const customLoader = serverLoader(async () => ({ ok: true }), { scope: 'public' });",
      ].join('\n'),
    );

    writeFileSync(
      join(srcDir, 'pages', 'View.tsx'),
      [
        "import { externalStream } from 'some-npm-pkg';",
        "import { customLoader } from '~/entities/custom.server';",
        'export function View() {',
        '  const streamVal = externalStream.read();',
        '  const data = customLoader.read({});',
        '  return <div>{String(streamVal)}{String(data.ok)}</div>;',
        '}',
      ].join('\n'),
    );

    writeFileSync(
      join(appDir, 'alias-test', 'page.tsx'),
      [
        "import { View } from '~/pages/View';",
        'export default function Page() { return <View />; }',
      ].join('\n'),
    );

    const manifest = generateRouteManifest(appDir, tempDir, { '~': srcDir });
    const route = manifest.routes.find((r) => r.path === '/alias-test');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders.map((l) => l.loaderName)).toEqual(['customLoader']);
  });

  it('resolves loader metadata across two-step aliased import and re-export chains', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(join(appDir, 'alias-reexport'), { recursive: true });
    mkdirSync(join(srcDir, 'lib'), { recursive: true });

    writeFileSync(
      join(srcDir, 'lib', 'real-loader.ts'),
      [
        "import { serverLoader } from 'reknew';",
        'export const chainedLoader = serverLoader(async () => ({ ok: true }), { id: "chainedLoaderId", scope: "public" });',
      ].join('\n'),
    );

    writeFileSync(
      join(srcDir, 'lib', 'reexport.ts'),
      ["import { chainedLoader } from '~/lib/real-loader';", 'export { chainedLoader };'].join(
        '\n',
      ),
    );

    writeFileSync(
      join(appDir, 'alias-reexport', 'page.tsx'),
      [
        "import { chainedLoader } from '~/lib/reexport';",
        'export default function Page() { const d = chainedLoader.read({}); return <div>{String(d.ok)}</div>; }',
      ].join('\n'),
    );

    const manifest = generateRouteManifest(appDir, tempDir, { '~': srcDir });
    const route = manifest.routes.find((r) => r.path === '/alias-reexport');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders.map((l) => l.loaderId)).toEqual(['chainedLoaderId']);
  });

  it('hoists loaders called in child components with symbolic JSX props and mixed literals', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(join(appDir, 'posts', '[postId]'), { recursive: true });
    mkdirSync(join(srcDir, 'entities'), { recursive: true });
    mkdirSync(join(srcDir, 'widgets'), { recursive: true });

    writeFileSync(
      join(srcDir, 'entities', 'article.server.ts'),
      [
        "import { serverLoader } from 'reknew';",
        "export const articleLoader = serverLoader(async () => ({ title: 'ok' }), { id: 'article_loader', scope: 'public' });",
      ].join('\n'),
    );

    writeFileSync(
      join(srcDir, 'widgets', 'PostDetail.tsx'),
      [
        "import { articleLoader } from '../entities/article.server';",
        'export function PostDetail({ id, limit }: { id: string; limit: number }) {',
        '  const article = articleLoader.read({ postId: id, limit });',
        '  return <article>{article.title}</article>;',
        '}',
      ].join('\n'),
    );

    writeFileSync(
      join(appDir, 'posts', '[postId]', 'page.tsx'),
      [
        "import { PostDetail } from '../../../src/widgets/PostDetail';",
        'export default function PostPage({ params }: { params: { postId: string } }) {',
        '  return <PostDetail id={params.postId} limit={10} />;',
        '}',
      ].join('\n'),
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const route = manifest.routes.find((r) => r.path === '/posts/:postId');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders).toHaveLength(1);

    const hoisted = route?.hoistedLoaders[0];
    expect(hoisted?.loaderName).toBe('articleLoader');
    expect(hoisted?.argsSource).toBe('params');
    expect(hoisted?.paramKeyMap).toEqual({ postId: 'postId' });
    expect(hoisted?.literalArgs).toEqual({ limit: 10 });
    expect(resolveLoaderArgs(hoisted, { postId: '42' }, new URLSearchParams())).toEqual({
      postId: '42',
      limit: 10,
    });
  });

  it('hoists loaders called inside imported custom hooks when passed route params', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(join(appDir, 'posts', '[postId]'), { recursive: true });
    mkdirSync(join(srcDir, 'entities'), { recursive: true });
    mkdirSync(join(srcDir, 'features'), { recursive: true });

    writeFileSync(
      join(srcDir, 'entities', 'article.server.ts'),
      [
        "import { serverLoader } from 'reknew';",
        "export const articleLoader = serverLoader(async () => ({ title: 'ok' }), { id: 'article_loader', scope: 'public' });",
      ].join('\n'),
    );

    writeFileSync(
      join(srcDir, 'features', 'useArticle.ts'),
      [
        "import { articleLoader } from '../entities/article.server';",
        'export function useArticle(postId: string) {',
        '  return articleLoader.read({ postId });',
        '}',
      ].join('\n'),
    );

    writeFileSync(
      join(appDir, 'posts', '[postId]', 'page.tsx'),
      [
        "import { useArticle } from '../../../src/features/useArticle';",
        'export default function PostPage({ params }: { params: { postId: string } }) {',
        '  const article = useArticle(params.postId);',
        '  return <article>{article.title}</article>;',
        '}',
      ].join('\n'),
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const route = manifest.routes.find((r) => r.path === '/posts/:postId');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders).toHaveLength(1);
    expect(route?.hoistedLoaders[0]?.loaderName).toBe('articleLoader');
    expect(route?.hoistedLoaders[0]?.argsSource).toBe('params');
    expect(route?.hoistedLoaders[0]?.paramKeyMap).toEqual({ postId: 'postId' });
  });

  it('propagates symbolic bindings across two-stage Page -> Container -> useArticle chains', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(join(appDir, 'posts', '[postId]'), { recursive: true });
    mkdirSync(join(srcDir, 'entities'), { recursive: true });
    mkdirSync(join(srcDir, 'features'), { recursive: true });
    mkdirSync(join(srcDir, 'widgets'), { recursive: true });

    writeFileSync(
      join(srcDir, 'entities', 'article.server.ts'),
      [
        "import { serverLoader } from 'reknew';",
        "export const articleLoader = serverLoader(async () => ({ title: 'ok' }), { id: 'article_loader', scope: 'public' });",
      ].join('\n'),
    );

    writeFileSync(
      join(srcDir, 'features', 'useArticle.ts'),
      [
        "import { articleLoader } from '../entities/article.server';",
        'export function useArticle(targetId: string) {',
        '  return articleLoader.read({ postId: targetId });',
        '}',
      ].join('\n'),
    );

    writeFileSync(
      join(srcDir, 'widgets', 'Container.tsx'),
      [
        "import { useArticle } from '../features/useArticle';",
        'export function Container(props: { slugOrId: string }) {',
        '  const resolvedId = props.slugOrId;',
        '  const article = useArticle(resolvedId);',
        '  return <section>{article.title}</section>;',
        '}',
      ].join('\n'),
    );

    writeFileSync(
      join(appDir, 'posts', '[postId]', 'page.tsx'),
      [
        "import { Container } from '../../../src/widgets/Container';",
        'export default function PostPage({ params }: { params: { postId: string } }) {',
        '  const { postId: pid } = params;',
        '  return <Container slugOrId={pid} />;',
        '}',
      ].join('\n'),
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const route = manifest.routes.find((r) => r.path === '/posts/:postId');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders).toHaveLength(1);
    expect(route?.hoistedLoaders[0]?.loaderName).toBe('articleLoader');
    expect(route?.hoistedLoaders[0]?.argsSource).toBe('params');
    expect(route?.hoistedLoaders[0]?.paramKeyMap).toEqual({ postId: 'postId' });
  });

  it('isolates symbolic bindings per function scope so sibling functions do not leak local bindings', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(join(appDir, 'posts', '[postId]'), { recursive: true });
    mkdirSync(join(srcDir, 'entities'), { recursive: true });

    writeFileSync(
      join(srcDir, 'entities', 'loaders.server.ts'),
      [
        "import { serverLoader } from 'reknew';",
        "export const articleLoader = serverLoader(async () => ({ title: 'a' }), { id: 'article_loader', scope: 'public' });",
        "export const otherLoader = serverLoader(async () => ({ title: 'b' }), { id: 'other_loader', scope: 'public' });",
      ].join('\n'),
    );

    writeFileSync(
      join(appDir, 'posts', '[postId]', 'page.tsx'),
      [
        "import { articleLoader, otherLoader } from '../../../src/entities/loaders.server';",
        'export default function ComponentA({ params }: { params: { postId: string } }) {',
        '  const id = params.postId;',
        '  const article = articleLoader.read({ postId: id });',
        '  return <article>{article.title}</article>;',
        '}',
        'export function ComponentB({ id }: { id: string }) {',
        '  const other = otherLoader.read({ id });',
        '  return <div>{other.title}</div>;',
        '}',
      ].join('\n'),
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const route = manifest.routes.find((r) => r.path === '/posts/:postId');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders).toHaveLength(1);
    expect(route?.hoistedLoaders[0]?.loaderName).toBe('articleLoader');
  });

  it('ignores plain *Loader() function calls, skips import type recursion, and excludes unresolved imports from hoistedLoaders', () => {
    const appDir = join(tempDir, 'app');
    const srcDir = join(tempDir, 'src');
    mkdirSync(join(appDir, 'clean-hoist'), { recursive: true });
    mkdirSync(join(srcDir, 'lib'), { recursive: true });

    writeFileSync(
      join(srcDir, 'lib', 'real-loader.server.ts'),
      [
        "import { serverLoader } from 'reknew';",
        "export const realLoader = serverLoader(async () => ({ ok: true }), { scope: 'public' });",
      ].join('\n'),
    );

    writeFileSync(
      join(srcDir, 'lib', 'type-only-target.tsx'),
      [
        "import { realLoader } from './real-loader.server';",
        'export type TargetType = { label: string };',
        'export function TargetView() {',
        '  const d = realLoader.read();',
        '  return <span>{String(d.ok)}</span>;',
        '}',
      ].join('\n'),
    );

    writeFileSync(
      join(appDir, 'clean-hoist', 'page.tsx'),
      [
        "import type { SomeType } from '../src/non-existent-type';",
        "import type { TargetType } from '../../src/lib/type-only-target';",
        "import { type TargetView } from '../../src/lib/type-only-target';",
        "import { imageLoader } from './missing-image-loader';",
        "import { fakeLoader } from './does-not-exist';",
        'export default function CleanHoistPage() {',
        '  const img = imageLoader({ src: "/a.jpg", width: 400 });',
        '  const fake = fakeLoader.read();',
        '  const t: SomeType | TargetType | typeof TargetView | null = null;',
        '  return <div>{String(img)}{String(fake)}{String(t)}</div>;',
        '}',
      ].join('\n'),
    );

    const manifest = generateRouteManifest(appDir, tempDir);
    const route = manifest.routes.find((r) => r.path === '/clean-hoist');
    expect(route).toBeDefined();
    expect(route?.hoistedLoaders).toEqual([]);
  });
});
