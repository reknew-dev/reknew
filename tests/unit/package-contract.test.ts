import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../packages/reknew/package.json'),
    'utf8',
  ),
);

function DistSingletonConsumer({
  loader,
  reactCreateElement,
}: {
  loader: { read: (args: Record<string, never>) => { ok: boolean } };
  reactCreateElement: typeof import('react').createElement;
}) {
  const data = loader.read({});
  return reactCreateElement('div', null, String(data.ok));
}

describe('reknew package contract', () => {
  it('is a single pure ESM package named reknew', () => {
    expect(packageJson.name).toBe('reknew');
    expect(packageJson.type).toBe('module');
  });

  it('exposes exactly the four subpath exports', () => {
    expect(Object.keys(packageJson.exports)).toEqual(['.', './server', './vite', './types']);
  });

  it.each([
    ['.', 'index'],
    ['./server', 'server'],
    ['./vite', 'vite'],
    ['./types', 'types'],
  ])('maps %s to dist/%s with types and import conditions', (subpath, entryName) => {
    expect(packageJson.exports[subpath]).toEqual({
      types: `./dist/${entryName}.d.ts`,
      import: `./dist/${entryName}.js`,
    });
  });

  it('publishes dist, docs, skills, README and LICENSE', () => {
    expect(packageJson.files).toEqual(['dist', 'docs', 'skills', 'README.md', 'LICENSE']);
  });

  it('declares React 19.2+ and optional Vite peerDependencies', () => {
    expect(packageJson.peerDependencies).toEqual({
      react: '^19.2.0',
      'react-dom': '^19.2.0',
      vite: '>=6.0.0',
    });
    expect(packageJson.peerDependenciesMeta).toEqual({
      vite: { optional: true },
    });
  });

  it('exports root client and server utilities from src/index', async () => {
    const rootIndex = await import('../../packages/reknew/src/index');
    expect(typeof rootIndex.serverLoader).toBe('function');
    expect(typeof rootIndex.serverAction).toBe('function');
    expect(typeof rootIndex.createTag).toBe('function');
    expect(typeof rootIndex.invalidate).toBe('function');
    expect(typeof rootIndex.redirect).toBe('function');
    expect(typeof rootIndex.notFound).toBe('function');
    expect(typeof rootIndex.createHead).toBe('function');
    expect(typeof rootIndex.renderHeadElements).toBe('function');
    expect(typeof rootIndex.hydrateClient).toBe('function');
    expect(typeof rootIndex.ingestInitialCache).toBe('function');
    expect(typeof rootIndex.Image).toBe('function');
    expect(typeof rootIndex.Link).toBe('function');
    expect(typeof rootIndex.RouterRoot).toBe('function');
    expect(typeof rootIndex.useRouter).toBe('function');
    expect(typeof rootIndex.useParams).toBe('function');
    expect(typeof rootIndex.createPrefetchQueue).toBe('function');
    expect(typeof rootIndex.setReloadRequired).toBe('function');
    expect(typeof rootIndex.isReloadRequired).toBe('function');
    expect(typeof rootIndex.defaultPrefetchQueue).toBe('object');
  });

  it('exports server core utilities from src/server/index', async () => {
    const serverIndex = await import('../../packages/reknew/src/server/index');
    expect(typeof serverIndex.generateWeakEtag).toBe('function');
    expect(typeof serverIndex.parseIfNoneMatch).toBe('function');
    expect(typeof serverIndex.matchesIfNoneMatch).toBe('function');
    expect(typeof serverIndex.createRequestContext).toBe('function');
    expect(typeof serverIndex.runWithRequestContext).toBe('function');
    expect(typeof serverIndex.getRequestContext).toBe('function');
    expect(typeof serverIndex.createServerMemoryCache).toBe('function');
    expect(typeof serverIndex.PublicLoaderSecurityError).toBe('function');
    expect(typeof serverIndex.handlePublicLoader).toBe('function');
    expect(typeof serverIndex.handlePrivateBatch).toBe('function');
    expect(typeof serverIndex.handleAction).toBe('function');
    expect(typeof serverIndex.handleRpcRequest).toBe('function');
    expect(typeof serverIndex.handleSsr).toBe('function');
    expect(typeof serverIndex.ssrHandler).toBe('function');
    expect(typeof serverIndex.generateCspNonce).toBe('function');
    expect(typeof serverIndex.createCspHeader).toBe('function');
    expect(typeof serverIndex.generateEarlyHeadHtml).toBe('function');
    expect(typeof serverIndex.generateClosingHtml).toBe('function');
    expect(typeof serverIndex.generatePushScript).toBe('function');
  });

  it('exports compiler utilities from src/compiler/index', async () => {
    const viteIndex = await import('../../packages/reknew/src/compiler/index');
    expect(typeof viteIndex.reknew).toBe('function');
    expect(typeof viteIndex.default).toBe('function');
    expect(typeof viteIndex.transformServerCode).toBe('function');
    expect(typeof viteIndex.assertClientBoundary).toBe('function');
    expect(typeof viteIndex.isNodeBuiltin).toBe('function');
    expect(typeof viteIndex.isServerOnlyModule).toBe('function');
    expect(typeof viteIndex.scanRouteTree).toBe('function');
    expect(typeof viteIndex.generateRoutesDeclaration).toBe('function');
    expect(typeof viteIndex.generateRouteManifest).toBe('function');
    expect(typeof viteIndex.matchRoute).toBe('function');
    expect(typeof viteIndex.analyzeRouteModule).toBe('function');
  });

  it('shares DataCacheContext and AsyncLocalStorage singletons across built dist entrypoints', async () => {
    const distDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../packages/reknew/dist');
    const distIndex = await import(pathToFileURL(join(distDir, 'index.js')).href);
    const distServer = await import(pathToFileURL(join(distDir, 'server.js')).href);
    const distVite = await import(pathToFileURL(join(distDir, 'vite.js')).href);
    const React = await import('react');
    const { renderToString } = await import('react-dom/server');

    const loaderFromServer = distServer.serverLoader(async () => ({ ok: true }), {
      id: 'distSingletonLoader',
      scope: 'public',
    });
    const cache = distIndex.createDataCache();
    cache.setEntryData('distSingletonLoader:{}', { ok: true }, { scope: 'public' });

    const html = renderToString(
      React.createElement(
        distIndex.DataCacheProvider,
        { cache },
        React.createElement(DistSingletonConsumer, {
          loader: loaderFromServer,
          reactCreateElement: React.createElement,
        }),
      ),
    );
    expect(html).toContain('true');

    const ctx = distServer.createRequestContext({ requestId: 'dist_als_check' });
    const seenFromVite = await distServer.runWithRequestContext(ctx, async () => {
      return distVite ? distServer.getRequestContext()?.requestId : undefined;
    });
    expect(seenFromVite).toBe('dist_als_check');

    const serverJs = readFileSync(join(distDir, 'server.js'), 'utf8');
    const indexJs = readFileSync(join(distDir, 'index.js'), 'utf8');
    expect(serverJs).toContain('node:async_hooks');
    expect(serverJs).toContain('/* @vite-ignore */');
    expect(indexJs).not.toMatch(/from ['"](node:)?(async_hooks|fs|path|http|crypto)['"]/);
  });

  it('emits clean dist .d.ts files compatible with consumer tsconfig and vite/client without leaking magic-string', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const distDir = resolve(repoRoot, 'packages/reknew/dist');
    const viteDts = readFileSync(join(distDir, 'vite.d.ts'), 'utf8');
    const typesDts = readFileSync(join(distDir, 'types.d.ts'), 'utf8');
    expect(typesDts).not.toContain('React.ComponentType');
    expect(viteDts).not.toContain('magic-string');

    const tempDir = mkdtempSync(join(tmpdir(), 'reknew-consumer-tsc-'));
    try {
      const routesDtsFile = join(tempDir, 'routes.d.ts');
      writeFileSync(
        routesDtsFile,
        `export type ValidRoutePath = '/' | \`/posts/\${string}\`;
export interface RouteParams {
  '/': Record<string, never>;
  '/posts/:postId': { postId: string };
}
declare module 'reknew/types' {
  export interface ReknewRouteMap extends RouteParams {}
  export interface ReknewRouteConfig {
    validPath: ValidRoutePath;
  }
}
`,
        'utf8',
      );
      const entryFile = join(tempDir, 'consumer.ts');
      writeFileSync(
        entryFile,
        `/// <reference types="vite/client" />
import type {
  CacheClient,
  OptionalArgsTuple,
  ReknewConfig,
  RouteManifest,
  Schema,
} from 'reknew/types';
import type { TransformResult } from 'reknew/vite';
import { serverLoader, type SsrHandlerOptions } from 'reknew/server';
import { type AppRoutePath, type DataCacheProvider, useParams } from 'reknew';

const defaultedPageSchema: Schema<{ page: number }, { page?: number }> = {
  parse: (raw: unknown) => ({
    page: (raw as { page?: number } | undefined)?.page ?? 1,
  }),
};
const pagedLoader = serverLoader(async (args) => ({ page: args.page }), {
  id: 'contractPagedLoader',
  scope: 'public',
  schema: defaultedPageSchema,
});
const emptyObjSchema: Schema<Record<string, never>> = {
  parse: () => ({}),
};
const emptyObjLoader = serverLoader(async () => ({ items: 1 }), {
  id: 'contractEmptyObjLoader',
  scope: 'public',
  schema: emptyObjSchema,
});
const voidLoader = serverLoader(async () => 'ready', {
  id: 'contractVoidLoader',
  scope: 'public',
});
const requiredLoader = serverLoader(async (args: { postId: string }) => args.postId, {
  id: 'contractRequiredLoader',
  scope: 'public',
});
function readDefaultedPage(): number {
  const zeroArgEmpty = emptyObjLoader.read();
  const zeroArgVoid = voidLoader.read();
  // @ts-expect-error required postId must not allow zero-arg read
  const invalidZeroArg = requiredLoader.read();
  return pagedLoader.read().page + zeroArgEmpty.items + zeroArgVoid.length + invalidZeroArg.length;
}
async function invokeZeroArgServer(): Promise<number> {
  return (await pagedLoader()).page;
}

const cfg: ReknewConfig = { mode: 'stateful', security: { secrets: ['test-secret'] } };
const metaEnvCheck: boolean = import.meta.env.DEV;
const routePath: AppRoutePath = '/posts/1';
function checkParams(): string {
  const params = useParams<'/posts/:postId'>();
  const untypedParams = useParams();
  const customParams = useParams<{ custom: string }>();
  const maybeId: string | undefined = untypedParams.postId;
  return params.postId + ':' + (maybeId ?? '') + ':' + customParams.custom;
}
export type {
  CacheClient,
  DataCacheProvider,
  OptionalArgsTuple,
  ReknewConfig,
  RouteManifest,
  TransformResult,
  SsrHandlerOptions,
};
export type { cfg, checkParams, invokeZeroArgServer, metaEnvCheck, readDefaultedPage, routePath };
`,
        'utf8',
      );

      const program = ts.createProgram([entryFile, routesDtsFile], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        baseUrl: tempDir,
        paths: {
          reknew: [join(distDir, 'index.d.ts')],
          'reknew/server': [join(distDir, 'server.d.ts')],
          'reknew/vite': [join(distDir, 'vite.d.ts')],
          'reknew/types': [join(distDir, 'types.d.ts')],
        },
        types: ['vite/client', 'react', 'react-dom'],
        typeRoots: [resolve(repoRoot, 'node_modules/@types'), resolve(repoRoot, 'node_modules')],
      });
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === entryFile || d.file?.fileName.startsWith(distDir));
      const formatted = diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      );
      expect(formatted).toEqual([]);

      const unaugmentedFile = join(tempDir, 'unaugmented.ts');
      writeFileSync(
        unaugmentedFile,
        `import { useParams } from 'reknew';
export function checkBareParams(): string | undefined {
  const bare = useParams();
  return bare.postId;
}
`,
        'utf8',
      );
      const bareProgram = ts.createProgram([unaugmentedFile], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        baseUrl: tempDir,
        paths: {
          reknew: [join(distDir, 'index.d.ts')],
          'reknew/server': [join(distDir, 'server.d.ts')],
          'reknew/vite': [join(distDir, 'vite.d.ts')],
          'reknew/types': [join(distDir, 'types.d.ts')],
        },
        types: ['react', 'react-dom'],
        typeRoots: [resolve(repoRoot, 'node_modules/@types'), resolve(repoRoot, 'node_modules')],
      });
      const bareDiagnostics = ts
        .getPreEmitDiagnostics(bareProgram)
        .filter((d) => d.file?.fileName === unaugmentedFile || d.file?.fileName.startsWith(distDir))
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(bareDiagnostics).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('declares npm provenance repository metadata, LICENSE file, and valid semver version in create-reknew', () => {
    const createReknewPkg = JSON.parse(
      readFileSync(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          '../../packages/create-reknew/package.json',
        ),
        'utf8',
      ),
    );
    expect(createReknewPkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(createReknewPkg.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/reknew-dev/reknew.git',
      directory: 'packages/create-reknew',
    });
    expect(createReknewPkg.files).toContain('LICENSE');
  });

  it('omits external sourcemap files from packages/reknew/dist', () => {
    const distDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../packages/reknew/dist');
    const mapFiles = readdirSync(distDir).filter((file) => file.endsWith('.map'));
    expect(mapFiles).toEqual([]);
  });

  it('bundles llms.txt, llms-full.txt, guide docs, and SKILL.md inside packages/reknew', () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const pkgRoot = resolve(repoRoot, 'packages/reknew');
    const bundledLlmsTxt = resolve(pkgRoot, 'docs/llms.txt');
    const bundledLlmsFull = resolve(pkgRoot, 'docs/llms-full.txt');
    const bundledSkill = resolve(pkgRoot, 'skills/reknew/SKILL.md');
    const rootLlmsFull = resolve(repoRoot, 'docs/llms-full.txt');

    expect(existsSync(bundledLlmsTxt)).toBe(true);
    expect(existsSync(bundledLlmsFull)).toBe(true);
    expect(existsSync(bundledSkill)).toBe(true);
    expect(existsSync(rootLlmsFull)).toBe(true);

    const bundledBytes = readFileSync(bundledLlmsFull);
    const rootBytes = readFileSync(rootLlmsFull);
    expect(bundledBytes.equals(rootBytes)).toBe(true);

    const fullText = rootBytes.toString('utf8');
    expect(fullText).toContain('# Getting Started');
    expect(fullText).toContain('# Core Concepts');
    expect(fullText).toContain('# Routing, API Routes & Middleware');
    expect(fullText).toContain('# Caching & Security');
    expect(fullText).toContain('# Deployment');
  });
});
