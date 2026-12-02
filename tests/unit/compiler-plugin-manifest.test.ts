import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as compilerEntry from '../../packages/reknew/src/compiler/index';
import { reknew } from '../../packages/reknew/src/compiler/vite-plugin';

describe('Vite plugin manifest & route watcher integration', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = join(
      tmpdir(),
      `reknew-vite-manifest-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('exports route and manifest generator utilities from compiler entry', () => {
    expect(typeof compilerEntry.scanRouteTree).toBe('function');
    expect(typeof compilerEntry.generateRoutesDeclaration).toBe('function');
    expect(typeof compilerEntry.generateRouteManifest).toBe('function');
    expect(typeof compilerEntry.matchRoute).toBe('function');
    expect(typeof compilerEntry.analyzeRouteModule).toBe('function');
  });

  it('generates .reknew/routes.d.ts and .reknew/route-manifest.json on buildStart', async () => {
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'posts', '[id]'), { recursive: true });

    writeFileSync(join(appDir, 'layout.tsx'), 'export default function Layout() {}');
    writeFileSync(join(appDir, 'page.tsx'), 'export default function HomePage() {}');
    writeFileSync(
      join(appDir, 'posts', '[id]', 'page.tsx'),
      'export default function PostPage() {}',
    );

    const plugin = reknew();

    const configResolved = plugin.configResolved as
      | ((config: { root: string }) => void)
      | undefined;
    expect(typeof configResolved).toBe('function');
    configResolved?.({ root: tempDir });

    const buildStart = plugin.buildStart as (() => void | Promise<void>) | undefined;
    expect(typeof buildStart).toBe('function');
    await buildStart?.();

    const dotReknewDir = join(tempDir, '.reknew');
    const routesDtsPath = join(dotReknewDir, 'routes.d.ts');
    const manifestJsonPath = join(dotReknewDir, 'route-manifest.json');

    expect(existsSync(routesDtsPath)).toBe(true);
    expect(existsSync(manifestJsonPath)).toBe(true);

    const routesDts = readFileSync(routesDtsPath, 'utf8');
    expect(routesDts).toContain('export type ValidRoutePath =');
    expect(routesDts).toContain("'/posts/:id': { id: string };");

    const manifestJson = JSON.parse(readFileSync(manifestJsonPath, 'utf8'));
    expect(manifestJson.version).toBe(1);
    expect(manifestJson.routes).toHaveLength(2);
  });
});
