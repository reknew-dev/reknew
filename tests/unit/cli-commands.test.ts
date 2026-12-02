import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerCacheStoreAdapter } from '../../packages/reknew/src/types';

const createViteServerTracker = vi.hoisted(() => ({
  blockInHelpTest: false,
  calls: 0,
}));

vi.mock('vite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vite')>();
  return {
    ...actual,
    createServer: async (...args: Parameters<typeof actual.createServer>) => {
      createViteServerTracker.calls += 1;
      if (createViteServerTracker.blockInHelpTest) {
        throw new Error('Vite dev server should not start when -h help flag is passed');
      }
      return actual.createServer(...args);
    },
  };
});

import * as cliModule from '../../packages/reknew/src/cli';

const { runCli } = cliModule;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('reknew CLI (dev / build / start)', () => {
  let tempDir: string;
  let prevExitCode: typeof process.exitCode;

  beforeEach(() => {
    prevExitCode = process.exitCode;
    process.exitCode = undefined;
    tempDir = join(
      tmpdir(),
      `reknew-cli-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
  });

  afterEach(() => {
    process.exitCode = prevExitCode;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('prints help guidance for dev, build, and start when invoked with --help', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCli(['--help'], tempDir);
      const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(output).toContain('dev');
      expect(output).toContain('build');
      expect(output).toContain('start');
      expect(process.exitCode).toBeUndefined();
    } finally {
      logSpy.mockRestore();
    }
  });

  it('reports missing build artifacts and sets non-zero exitCode when running start in an unbuilt project', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runCli(['start'], tempDir);
      const errOutput = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(errOutput).toContain('Run "reknew build" first.');
      expect(process.exitCode).toBe(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('builds dist/client/.vite/manifest.json and dist/server/entry.js via runCli(["build"])', async () => {
    symlinkSync(
      resolve(REPO_ROOT, 'examples/basic-blog/node_modules'),
      join(tempDir, 'node_modules'),
    );
    writeFileSync(
      join(tempDir, 'package.json'),
      JSON.stringify({ name: 'cli-build-fixture', private: true, type: 'module' }),
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'vite.config.ts'),
      "import reknew from 'reknew/vite';\nimport { defineConfig } from 'vite';\nexport default defineConfig({ plugins: [reknew()] });\n",
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'reknew.config.ts'),
      "export default { mode: 'stateful', security: { secrets: ['cli-build-secret'] } };\n",
      'utf8',
    );
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'layout.tsx'),
      'import type { ReactNode } from \'react\';\nexport default function RootLayout({ children }: { children: ReactNode }) {\n  return <div id="root-wrap">{children}</div>;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      [
        "import { serverLoader } from 'reknew';",
        "const helloLoader = serverLoader(async () => ({ title: 'CLI Built' }), { id: 'cliHelloLoader', scope: 'public', serverStaleTime: 60000 });",
        'export default function HomePage() {',
        '  const data = helloLoader.read({});',
        '  return <main>{data.title}</main>;',
        '}',
      ].join('\n'),
      'utf8',
    );

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runCli(['build'], tempDir);
    } finally {
      logSpy.mockRestore();
    }

    const clientManifestPath = join(tempDir, 'dist', 'client', '.vite', 'manifest.json');
    const serverEntryPath = join(tempDir, 'dist', 'server', 'entry.js');

    expect(existsSync(clientManifestPath)).toBe(true);
    expect(existsSync(serverEntryPath)).toBe(true);

    const clientManifest = JSON.parse(readFileSync(clientManifestPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(Object.keys(clientManifest).some((k) => k.includes('virtual:reknew/client-entry'))).toBe(
      true,
    );

    const stdout = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import * as m from ${JSON.stringify(pathToFileURL(serverEntryPath).href)}; console.log(JSON.stringify({ hasMatch: typeof m.manifest?.match === 'function', rootMatched: m.manifest.match('/') !== null, hasGetLoaders: typeof m.getLoaders === 'function', hasGetActions: typeof m.getActions === 'function', secrets: m.config?.security?.secrets ?? null }));`,
      ],
      { cwd: tempDir, encoding: 'utf8' },
    );
    const verified = JSON.parse(stdout.trim()) as {
      hasMatch: boolean;
      rootMatched: boolean;
      hasGetLoaders: boolean;
      hasGetActions: boolean;
      secrets: string[] | null;
    };
    expect(verified).toEqual({
      hasMatch: true,
      rootMatched: true,
      hasGetLoaders: true,
      hasGetActions: true,
      secrets: ['cli-build-secret'],
    });
  }, 30_000);

  it('prints help guidance without launching Vite dev server when -h follows a subcommand', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    createViteServerTracker.blockInHelpTest = true;
    createViteServerTracker.calls = 0;
    try {
      await runCli(['dev', '-h'], tempDir);
      const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(output).toContain('Usage: reknew <command>');
      expect(createViteServerTracker.calls).toBe(0);
    } finally {
      createViteServerTracker.blockInHelpTest = false;
      logSpy.mockRestore();
    }
  });

  it('preserves cache.storeAdapter when running in serverless mode', async () => {
    const storeAdapter: ServerCacheStoreAdapter = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
      deleteByPrefix: vi.fn(async () => {}),
      invalidateTags: vi.fn(async () => {}),
    };

    const helper = (
      cliModule as unknown as {
        buildNodeOptionsFromEntry?: (
          entry: unknown,
          viteManifest: Record<string, { file: string }>,
          clientDistDir: string,
        ) => { memoryCache?: unknown };
      }
    ).buildNodeOptionsFromEntry;

    expect(typeof helper).toBe('function');
    const opts = await helper?.(
      {
        manifest: { routes: [], match: () => null },
        getLoaders: () => ({}),
        getActions: () => ({}),
        config: {
          mode: 'serverless',
          cache: { storeAdapter },
          security: { secrets: ['cli-test-secret'] },
        },
      },
      {},
      join(tempDir, 'dist/client'),
    );

    expect(opts?.memoryCache).toBeDefined();
  });

  it('forwards all 11 server runtime options from ReknewConfig.server to NodeAdapterOptions', async () => {
    const getCookies = vi.fn(() => ({ sid: '1' }));
    const getHeaders = vi.fn((req: Request) => req.headers);
    const getSessionUser = vi.fn(async () => ({ id: 'u1' }));
    const resolveUserScope = vi.fn(async () => 'scope-1');
    const resolvePostActionContext = vi.fn(async () => ({ userScope: 'scope-2' }));
    const onLog = vi.fn();

    const helper = (
      cliModule as unknown as {
        buildNodeOptionsFromEntry?: (
          entry: unknown,
          viteManifest: Record<string, { file: string }>,
          clientDistDir: string,
        ) => Record<string, unknown>;
      }
    ).buildNodeOptionsFromEntry;

    expect(typeof helper).toBe('function');
    const opts = await helper?.(
      {
        manifest: { routes: [], match: () => null },
        getLoaders: () => ({}),
        getActions: () => ({}),
        config: {
          mode: 'stateful',
          security: { secrets: ['cli-test-secret'] },
          server: {
            trustProxy: true,
            buildId: 'b9',
            lang: 'ko',
            rootId: 'app',
            cspTemplate: "default-src 'self' 'nonce-{nonce}'",
            getCookies,
            getHeaders,
            getSessionUser,
            resolveUserScope,
            resolvePostActionContext,
            onLog,
          },
        },
      },
      {},
      join(tempDir, 'dist/client'),
    );

    expect(opts?.trustProxy).toBe(true);
    expect(opts?.buildId).toBe('b9');
    expect(opts?.lang).toBe('ko');
    expect(opts?.rootId).toBe('app');
    expect(opts?.cspTemplate).toBe("default-src 'self' 'nonce-{nonce}'");
    expect(opts?.getCookies).toBe(getCookies);
    expect(opts?.getHeaders).toBe(getHeaders);
    expect(opts?.getSessionUser).toBe(getSessionUser);
    expect(opts?.resolveUserScope).toBe(resolveUserScope);
    expect(opts?.resolvePostActionContext).toBe(resolvePostActionContext);
    expect(opts?.onLog).toBe(onLog);
  });
});
