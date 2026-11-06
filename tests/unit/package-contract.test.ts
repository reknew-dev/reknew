import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(
  readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../../packages/reknew/package.json'),
    'utf8',
  ),
);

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

  it('publishes only dist, README and LICENSE', () => {
    expect(packageJson.files).toEqual(['dist', 'README.md', 'LICENSE']);
  });

  it('declares React 19.2+ peerDependencies', () => {
    expect(packageJson.peerDependencies).toEqual({
      react: '^19.2.0',
      'react-dom': '^19.2.0',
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
});
