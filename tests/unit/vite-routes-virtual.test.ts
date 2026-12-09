import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reknew } from '../../packages/reknew/src/compiler/vite-plugin';

describe('virtual:reknew/routes preloadable lazy and manifest generation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = join(
      tmpdir(),
      `reknew-routes-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('generates static literal component imports, deduplicated layouts, and dynamic head accessors', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', '[id]'), { recursive: true });

    writeFileSync(join(appDir, 'layout.tsx'), 'export default function Layout() {}');
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');
    writeFileSync(
      join(appDir, 'posts', '[id]', 'page.tsx'),
      'export default function PostPage() {}',
    );

    const plugin = reknew();
    const configResolved = plugin.configResolved as (config: { root: string }) => void;
    configResolved({ root: tempDir });

    const buildStart = plugin.buildStart as () => void;
    buildStart();

    const load = plugin.load as (id: string) => string | null;
    const routesCode = load('\0virtual:reknew/routes');

    expect(routesCode).not.toBeNull();
    expect(routesCode).toContain('function createPreloadableLazy(');
    expect(routesCode).toContain("status: 'fulfilled'");
    expect(routesCode).toContain('LazyComp.getModule');
    expect(routesCode).toContain('import("/app/layout.tsx")');
    expect(routesCode).toContain('import("/app/page.tsx")');
    expect(routesCode).toContain('import("/app/posts/[id]/page.tsx")');
    expect(routesCode).not.toContain("import('/' + filePath)");
    expect(routesCode).toContain('get head()');
    expect(routesCode).toContain('chunks: ["RootLayout","HomePage"]');
  });

  it('emits nested layouts array and layoutChunks in virtual:reknew/routes for nested layout trees', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'dashboard'), { recursive: true });

    writeFileSync(join(appDir, 'layout.tsx'), 'export default function RootLayout() {}');
    writeFileSync(
      join(appDir, 'dashboard', 'layout.tsx'),
      'export default function DashboardLayout() {}',
    );
    writeFileSync(
      join(appDir, 'dashboard', 'page.tsx'),
      'export default function DashboardPage() {}',
    );

    const plugin = reknew();
    const configResolved = plugin.configResolved as (config: { root: string }) => void;
    configResolved({ root: tempDir });

    const buildStart = plugin.buildStart as () => void;
    buildStart();

    const load = plugin.load as (id: string) => string | null;
    const routesCode = load('\0virtual:reknew/routes');

    expect(routesCode).not.toBeNull();
    expect(routesCode).toContain('import("/app/layout.tsx")');
    expect(routesCode).toContain('import("/app/dashboard/layout.tsx")');
    expect(routesCode).toMatch(/layouts:\s*\[_comp_\d+,\s*_comp_\d+\]/);
    expect(routesCode).toContain('layoutChunks: ["RootLayout","DashboardLayout"]');
  });

  it('emits static virtual:reknew/server-manifest without React.lazy for production SSR servers', async () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', '[id]'), { recursive: true });

    writeFileSync(
      join(appDir, 'layout.tsx'),
      'export const head = () => ({ title: "Root" }); export default function RootLayout({ children }: { children: unknown }) { return children; }',
    );
    writeFileSync(
      join(appDir, 'posts', '[id]', 'page.tsx'),
      'export default function PostPage() { return null; }',
    );

    const plugin = reknew();
    const configResolved = plugin.configResolved as (config: { root: string }) => Promise<void>;
    await configResolved({ root: tempDir });

    const buildStart = plugin.buildStart as () => void;
    buildStart();

    const resolveId = plugin.resolveId as (
      source: string,
      importer?: string,
      opts?: { ssr?: boolean },
    ) => string | null;
    expect(resolveId('virtual:reknew/server-manifest', undefined, { ssr: true })).toBe(
      '\0virtual:reknew/server-manifest',
    );

    const load = plugin.load as (id: string) => string | null;
    const serverManifestCode = load('\0virtual:reknew/server-manifest');

    expect(serverManifestCode).not.toBeNull();
    expect(serverManifestCode).toContain('import * as _smod_');
    expect(serverManifestCode).toContain('getAllServerLoaders');
    expect(serverManifestCode).toContain('getAllServerActions');
    expect(serverManifestCode).toContain('regex: new RegExp(');
    expect(serverManifestCode).toContain('head:');
    expect(serverManifestCode).toContain('export const manifest =');
    expect(serverManifestCode).toContain('export function getLoaders()');
    expect(serverManifestCode).toContain('export function getActions()');
    expect(serverManifestCode).not.toContain('React.lazy');
  });

  it('wires root app/not-found.tsx and app/error.tsx across routes, server-manifest, and client-entry', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(appDir, { recursive: true });

    writeFileSync(join(appDir, 'layout.tsx'), 'export default function RootLayout() {}');
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');
    writeFileSync(join(appDir, 'not-found.tsx'), 'export default function RootNotFound() {}');
    writeFileSync(join(appDir, 'error.tsx'), 'export default function RootError() {}');

    const plugin = reknew();
    const configResolved = plugin.configResolved as (config: { root: string }) => void;
    configResolved({ root: tempDir });

    const buildStart = plugin.buildStart as () => void;
    buildStart();

    const load = plugin.load as (id: string) => string | null;
    const routesCode = load('\0virtual:reknew/routes') ?? '';
    const serverManifestCode = load('\0virtual:reknew/server-manifest') ?? '';
    const clientEntryCode = load('\0virtual:reknew/client-entry') ?? '';

    expect(routesCode).toContain('import("/app/not-found.tsx")');
    expect(routesCode).toContain('import("/app/error.tsx")');
    expect(routesCode).toContain('rootLayout:');
    expect(routesCode).toContain('notFound:');
    expect(routesCode).toContain('error:');

    expect(serverManifestCode).toContain('"/app/not-found.tsx"');
    expect(serverManifestCode).toContain('"/app/error.tsx"');
    expect(serverManifestCode).toContain('rootLayout:');
    expect(serverManifestCode).toContain('rootLayoutHead:');
    expect(serverManifestCode).toContain('layoutHeads:');
    expect(serverManifestCode).toContain('notFound:');
    expect(serverManifestCode).toContain('error:');

    expect(clientEntryCode).toContain('notFoundComponent: manifest.notFound');
    expect(clientEntryCode).toContain('errorComponent: manifest.error');
  });

  it('injects configureImages({ breakpoints }) symmetrically into client-entry and server-manifest', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');

    const plugin = reknew({ images: { breakpoints: [320, 640] } });
    const configResolved = plugin.configResolved as (config: { root: string }) => void;
    configResolved({ root: tempDir });

    const buildStart = plugin.buildStart as () => void;
    buildStart();

    const load = plugin.load as (id: string) => string | null;
    const clientEntryCode = load('\0virtual:reknew/client-entry') ?? '';
    const serverManifestCode = load('\0virtual:reknew/server-manifest') ?? '';

    expect(clientEntryCode).toContain('configureImages({ breakpoints: [320,640] })');
    expect(serverManifestCode).toContain("import { configureImages } from 'reknew';");
    expect(serverManifestCode).toContain('configureImages({ breakpoints: [320,640] })');
  });

  it('throws an explicit error when virtual:reknew/server-manifest is resolved in client builds', () => {
    const plugin = reknew();
    const resolveId = plugin.resolveId as (
      source: string,
      importer?: string,
      opts?: { ssr?: boolean },
    ) => string | null;

    expect(() =>
      resolveId('virtual:reknew/server-manifest', '/src/page.tsx', { ssr: false }),
    ).toThrow('server-only virtual module');
  });

  it('preloads manifest.rootLayout and manifest.notFound in virtual:reknew/client-entry when no route matches', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');

    const plugin = reknew();
    const configResolved = plugin.configResolved as (config: { root: string }) => void;
    configResolved({ root: tempDir });

    const buildStart = plugin.buildStart as () => void;
    buildStart();

    const load = plugin.load as (id: string) => string | null;
    const clientEntryCode = load('\0virtual:reknew/client-entry') ?? '';

    expect(clientEntryCode).toContain('manifest.rootLayout?.preload?.()');
    expect(clientEntryCode).toContain('manifest.notFound?.preload?.()');
    expect(clientEntryCode).toContain('isInitialNotFound');
    expect(clientEntryCode).toContain('initialNotFound');
  });

  it('emits apiRoutes and matchApi in virtual:reknew/server-manifest when app/api/health/route.ts exists', () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'api', 'health'), { recursive: true });
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');
    writeFileSync(
      join(appDir, 'api', 'health', 'route.ts'),
      'export const GET = () => Response.json({ ok: true });',
    );

    const plugin = reknew();
    const configResolved = plugin.configResolved as (config: { root: string }) => void;
    configResolved({ root: tempDir });

    const buildStart = plugin.buildStart as () => void;
    buildStart();

    const load = plugin.load as (id: string) => string | null;
    const serverManifestCode = load('\0virtual:reknew/server-manifest') ?? '';

    expect(serverManifestCode).toContain('/app/api/health/route.ts');
    expect(serverManifestCode).toContain('const apiRoutes = [');
    expect(serverManifestCode).toContain('function matchApi(');
    expect(serverManifestCode).toContain('apiRoutes,');
    expect(serverManifestCode).toContain('matchApi,');
  });

  it('emits default export and awaits async config factories in virtual:reknew/server-entry', async () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');

    const pluginWithoutConfig = reknew();
    await (
      pluginWithoutConfig.configResolved as (config: { root: string }) => Promise<void> | void
    )({ root: tempDir });
    (pluginWithoutConfig.buildStart as () => void)();

    const loadWithoutConfig = pluginWithoutConfig.load as (
      id: string,
      opts?: { ssr?: boolean },
    ) => string | null;
    const withoutConfigCode =
      loadWithoutConfig('\0virtual:reknew/server-entry', { ssr: true }) ?? '';

    expect(withoutConfigCode).toContain('export { manifest, getLoaders, getActions };');
    expect(withoutConfigCode).toContain(
      'export default { manifest, getLoaders, getActions, config };',
    );

    writeFileSync(
      join(tempDir, 'reknew.config.ts'),
      'export default async () => ({ mode: "stateful", security: { secrets: ["s"] } });\n',
      'utf8',
    );

    const pluginWithConfig = reknew();
    await (pluginWithConfig.configResolved as (config: { root: string }) => Promise<void> | void)({
      root: tempDir,
    });
    (pluginWithConfig.buildStart as () => void)();

    const loadWithConfig = pluginWithConfig.load as (
      id: string,
      opts?: { ssr?: boolean },
    ) => string | null;
    const withConfigCode = loadWithConfig('\0virtual:reknew/server-entry', { ssr: true }) ?? '';

    expect(withConfigCode).toContain('export { manifest, getLoaders, getActions };');
    expect(withConfigCode).toContain(
      'export default { manifest, getLoaders, getActions, config };',
    );
    expect(withConfigCode).toContain('await candidateConfig(');
  });
});
