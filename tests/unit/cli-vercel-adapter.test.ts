import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as cliModule from '../../packages/reknew/src/cli';
import * as serverModule from '../../packages/reknew/src/server/index';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('Vercel Build Output API v3 adapter', () => {
  let tempDir: string;
  let prevVercel: string | undefined;

  beforeEach(() => {
    prevVercel = process.env.VERCEL;
    tempDir = mkdtempSync(join(tmpdir(), 'reknew-vercel-adapter-'));
  });

  afterEach(() => {
    if (prevVercel === undefined) {
      delete process.env.VERCEL;
    } else {
      process.env.VERCEL = prevVercel;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('emits static assets, streaming .vc-config.json, traced node_modules, index.mjs, and v3 config.json', async () => {
    const clientDir = join(tempDir, 'dist', 'client');
    const serverDir = join(tempDir, 'dist', 'server');
    const tracedPkgDir = join(tempDir, 'fake_store', 'dep-pkg');

    mkdirSync(join(clientDir, '.vite'), { recursive: true });
    mkdirSync(join(clientDir, 'assets'), { recursive: true });
    mkdirSync(serverDir, { recursive: true });
    mkdirSync(tracedPkgDir, { recursive: true });

    writeFileSync(
      join(clientDir, '.vite', 'manifest.json'),
      JSON.stringify({ 'virtual:reknew/client-entry': { file: 'assets/app.js', isEntry: true } }),
      'utf8',
    );
    writeFileSync(join(clientDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');
    writeFileSync(join(clientDir, 'sw.js'), 'self.addEventListener("fetch", () => {});', 'utf8');
    writeFileSync(
      join(serverDir, 'entry.js'),
      'export const manifest = { routes: [], match: () => null }; export const getLoaders = () => ({}); export const getActions = () => ({});\n',
      'utf8',
    );
    writeFileSync(join(tracedPkgDir, 'index.js'), 'export const dep = true;\n', 'utf8');
    mkdirSync(join(tempDir, 'node_modules'), { recursive: true });
    symlinkSync(tracedPkgDir, join(tempDir, 'node_modules', 'dep-pkg'));

    const emitFn = (
      serverModule as unknown as {
        emitVercelBuildOutput?: (options: Record<string, unknown>) => Promise<void>;
      }
    ).emitVercelBuildOutput;

    expect(typeof emitFn).toBe('function');

    await emitFn?.({
      cwd: tempDir,
      vercelConfig: {
        runtime: 'nodejs22.x',
        regions: ['iad1'],
        maxDuration: 30,
        memory: 1024,
        nativeCache: true,
      },
      traceFiles: async () => ['node_modules/dep-pkg/index.js'],
      traceBase: tempDir,
    });

    const funcDir = join(tempDir, '.vercel', 'output', 'functions', '__reknew.func');
    const staticDir = join(tempDir, '.vercel', 'output', 'static');
    const copiedDepFile = join(funcDir, 'node_modules', 'dep-pkg', 'index.js');

    expect(existsSync(copiedDepFile)).toBe(true);
    expect(lstatSync(copiedDepFile).isSymbolicLink()).toBe(false);

    expect(existsSync(join(staticDir, 'assets', 'app.js'))).toBe(true);
    expect(existsSync(join(staticDir, 'sw.js'))).toBe(true);
    expect(existsSync(join(staticDir, '.vite'))).toBe(false);

    expect(existsSync(join(funcDir, 'entry.js'))).toBe(true);
    expect(existsSync(join(funcDir, 'manifest.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(funcDir, 'package.json'), 'utf8'))).toEqual({
      type: 'module',
    });

    const indexMjs = readFileSync(join(funcDir, 'index.mjs'), 'utf8');
    expect(indexMjs).toContain('createVercelPlatformAdapter');
    expect(indexMjs).toContain('createRequestHandler');
    expect(indexMjs).not.toContain('clientDistDir');
    const configSpreadIdx = indexMjs.indexOf('...config,');
    const serverlessModeIdx = indexMjs.indexOf("mode: 'serverless'");
    expect(configSpreadIdx).toBeGreaterThan(-1);
    expect(serverlessModeIdx).toBeGreaterThan(configSpreadIdx);

    const vcConfig = JSON.parse(readFileSync(join(funcDir, '.vc-config.json'), 'utf8'));
    expect(vcConfig).toMatchObject({
      runtime: 'nodejs22.x',
      handler: 'index.mjs',
      launcherType: 'Nodejs',
      supportsResponseStreaming: true,
      shouldAddHelpers: false,
      regions: ['iad1'],
      maxDuration: 30,
      memory: 1024,
    });

    const outputConfig = JSON.parse(
      readFileSync(join(tempDir, '.vercel', 'output', 'config.json'), 'utf8'),
    );
    expect(outputConfig.version).toBe(3);
    expect(outputConfig.routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '^/assets/(.*)$' }),
        expect.objectContaining({ src: '^/sw\\.js$' }),
        expect.objectContaining({ handle: 'filesystem' }),
        expect.objectContaining({ src: '/(.*)', dest: '/__reknew' }),
      ]),
    );
  });

  it('auto-detects VERCEL=1 during reknew build and emits .vercel/output', async () => {
    process.env.VERCEL = '1';
    const exampleNodeModules = resolve(REPO_ROOT, 'examples/basic-blog/node_modules');
    const tempNodeModules = join(tempDir, 'node_modules');
    mkdirSync(tempNodeModules, { recursive: true });
    for (const entry of readdirSync(exampleNodeModules)) {
      const entryPath = join(exampleNodeModules, entry);
      symlinkSync(realpathSync(entryPath), join(tempNodeModules, entry));
    }
    writeFileSync(
      join(tempDir, 'package.json'),
      JSON.stringify({ name: 'vercel-auto-test', private: true, type: 'module' }),
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'vite.config.ts'),
      "import reknew from 'reknew/vite';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [reknew()] });\n",
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'reknew.config.ts'),
      "export default { mode: 'serverless', security: { secrets: ['vercel-auto-secret'] } };\n",
      'utf8',
    );
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function HomePage() {\n  return <main>Vercel Home</main>;\n}\n',
      'utf8',
    );

    await cliModule.runCli(['build'], tempDir);

    const funcDir = join(tempDir, '.vercel', 'output', 'functions', '__reknew.func');
    expect(existsSync(join(funcDir, '.vc-config.json'))).toBe(true);
    expect(existsSync(join(tempDir, '.vercel', 'output', 'config.json'))).toBe(true);

    const funcNodeModules = join(funcDir, 'node_modules');
    const collectedPaths: string[] = [];
    const collectPaths = (dir: string): void => {
      if (!existsSync(dir)) {
        return;
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = join(dir, entry.name);
        collectedPaths.push(fullPath);
        if (entry.isDirectory()) {
          collectPaths(fullPath);
        }
      }
    };
    collectPaths(funcNodeModules);
    const nftFiles = collectedPaths.filter(
      (p) => p.includes('@vercel/nft') || p.includes('@vercel+nft'),
    );
    expect(nftFiles).toEqual([]);

    const isolatedDir = mkdtempSync(join(tmpdir(), 'reknew-isolated-func-'));
    try {
      cpSync(funcDir, isolatedDir, { recursive: true, verbatimSymlinks: true });
      const output = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import handler from "./index.mjs"; console.log(typeof handler);',
        ],
        { cwd: isolatedDir, encoding: 'utf8' },
      );
      expect(output.trim()).toBe('function');
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('preserves pnpm nested symlinks when restoring @vercel/nft traced dependencies', async () => {
    const serverDir = join(tempDir, 'dist', 'server');
    const pnpmTargetDir = join(
      tempDir,
      'node_modules',
      '.pnpm',
      'pkg-a@1.0.0',
      'node_modules',
      'pkg-a',
    );
    mkdirSync(serverDir, { recursive: true });
    mkdirSync(pnpmTargetDir, { recursive: true });
    writeFileSync(
      join(serverDir, 'entry.js'),
      'export const manifest = { routes: [], match: () => null }; export const getLoaders = () => ({}); export const getActions = () => ({});\n',
      'utf8',
    );
    writeFileSync(join(pnpmTargetDir, 'index.js'), 'export const pkgA = "ok";\n', 'utf8');
    symlinkSync('.pnpm/pkg-a@1.0.0/node_modules/pkg-a', join(tempDir, 'node_modules', 'pkg-a'));

    const emitFn = (
      serverModule as unknown as {
        emitVercelBuildOutput?: (options: Record<string, unknown>) => Promise<void>;
      }
    ).emitVercelBuildOutput;

    await emitFn?.({
      cwd: tempDir,
      traceFiles: async () => [
        'node_modules/pkg-a',
        'node_modules/.pnpm/pkg-a@1.0.0/node_modules/pkg-a/index.js',
      ],
      traceBase: tempDir,
    });

    const funcDir = join(tempDir, '.vercel', 'output', 'functions', '__reknew.func');
    const destLink = join(funcDir, 'node_modules', 'pkg-a');
    expect(lstatSync(destLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(destLink, 'index.js'), 'utf8')).toBe('export const pkgA = "ok";\n');
  });
});
