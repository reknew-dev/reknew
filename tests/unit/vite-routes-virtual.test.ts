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
});
