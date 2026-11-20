import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as viteEntry from '../../packages/reknew/src/compiler/index';
import { reknew } from '../../packages/reknew/src/compiler/vite-plugin';

describe('Vite Plugin integration (reknew)', () => {
  it('returns a Vite plugin object with pre enforcement and hooks', () => {
    const plugin = reknew();
    expect(plugin.name).toBe('reknew');
    expect(plugin.enforce).toBe('pre');
    expect(typeof plugin.resolveId).toBe('function');
    expect(typeof plugin.transform).toBe('function');
  });

  it('exports reknew as named and default export from compiler entry', () => {
    expect(viteEntry.reknew).toBeDefined();
    expect(viteEntry.default).toBe(viteEntry.reknew);
    expect(typeof viteEntry.transformServerCode).toBe('function');
    expect(typeof viteEntry.assertClientBoundary).toBe('function');
  });

  it('guards environment boundaries in client resolveId hook', () => {
    const plugin = reknew({
      security: {
        serverOnlyPackages: ['ioredis', '@prisma/client'],
      },
    });

    const resolve = plugin.resolveId as (
      source: string,
      importer: string | undefined,
      options?: { ssr?: boolean },
    ) => unknown;

    expect(() => resolve('node:fs', '/src/app/page.tsx', { ssr: false })).toThrowError(
      /Node\.js built-in module "node:fs" cannot be imported in client code/,
    );

    expect(() => resolve('./db.server', '/src/app/page.tsx', { ssr: false })).toThrowError(
      /Server-only module "\.\/db\.server" cannot be imported in client code/,
    );

    expect(() => resolve('@prisma/client', '/src/app/page.tsx', { ssr: false })).toThrowError(
      /Server-only package "@prisma\/client" cannot be imported in client code/,
    );

    expect(resolve('node:fs', '/src/app/page.tsx', { ssr: true })).toBeNull();
    expect(resolve('./db.server', '/src/app/page.tsx', { ssr: true })).toBeNull();
    expect(resolve('@prisma/client', '/src/app/page.tsx', { ssr: true })).toBeNull();
    expect(resolve('react', '/src/app/page.tsx', { ssr: false })).toBeNull();
  });

  it('transforms serverLoader and serverAction in client transform hook', async () => {
    const plugin = reknew();
    const transform = plugin.transform as (
      code: string,
      id: string,
      options?: { ssr?: boolean },
    ) => Promise<{ code: string; map?: unknown } | null> | { code: string; map?: unknown } | null;

    const sourceCode = `
import { serverLoader, serverAction, createTag } from 'reknew';
import { db } from './db.server';
import { marked } from 'marked';

export const articleTag = createTag('article');

export const articleLoader = serverLoader(
  async ({ id }: { id: string }) => {
    const post = await db.post.findUnique({ where: { id } });
    return { content: marked(post.content) };
  },
  { id: 'article_detail', scope: 'public' }
);

export const updateArticleAction = serverAction(
  async ({ id, title }: { id: string; title: string }) => {
    await db.post.update({ where: { id }, data: { title } });
    return { ok: true };
  },
  { id: 'update_article' }
);
`;

    const clientResult = await transform(sourceCode, '/src/entities/article/model.ts', {
      ssr: false,
    });

    expect(clientResult).not.toBeNull();
    expect(clientResult?.code).toContain('__createLoaderProxy("article_detail"');
    expect(clientResult?.code).toContain('__createActionProxy("update_article")');
    expect(clientResult?.code).toContain('createTag');
    expect(clientResult?.code).not.toContain('serverLoader(');
    expect(clientResult?.code).not.toContain('serverAction(');
    expect(clientResult?.code).not.toContain('db.post');
    expect(clientResult?.code).not.toContain('./db.server');
    expect(clientResult?.code).not.toContain('marked');

    const ssrResult = await transform(sourceCode, '/src/entities/article/model.ts', { ssr: true });
    expect(ssrResult).toBeNull();
  });

  it('skips transformation for node_modules or files without server functions', async () => {
    const plugin = reknew();
    const transform = plugin.transform as (
      code: string,
      id: string,
      options?: { ssr?: boolean },
    ) => Promise<{ code: string; map?: unknown } | null> | { code: string; map?: unknown } | null;

    const plainCode = `
export function Button() {
  return <button>Click</button>;
}
`;

    const plainResult = await transform(plainCode, '/src/components/Button.tsx', { ssr: false });
    expect(plainResult).toBeNull();

    const nodeModulesResult = await transform(
      'export const x = serverLoader(() => {});',
      '/node_modules/some-lib/index.js',
      { ssr: false },
    );
    expect(nodeModulesResult).toBeNull();
  });

  it('attaches SSR and RPC middleware in configureServer hook', async () => {
    const plugin = reknew();
    // biome-ignore lint/suspicious/noExplicitAny: mock middlewares array
    const mockMiddlewares: Array<(req: any, res: any, next: (err?: any) => void) => void> = [];
    const mockServer = {
      middlewares: {
        // biome-ignore lint/suspicious/noExplicitAny: mock use
        use: (fn: any) => mockMiddlewares.push(fn),
      },
      watcher: {
        on: () => {},
      },
    };

    // biome-ignore lint/suspicious/noExplicitAny: mock ViteDevServer
    (plugin.configureServer as any)?.(mockServer);

    expect(mockMiddlewares.length).toBeGreaterThan(0);

    // biome-ignore lint/suspicious/noExplicitAny: resolveId hook
    const resolveId = plugin.resolveId as any;
    expect(resolveId('virtual:reknew/client-entry')).toBe('\0virtual:reknew/client-entry');
    expect(resolveId('virtual:reknew/routes')).toBe('\0virtual:reknew/routes');

    // biome-ignore lint/suspicious/noExplicitAny: load hook
    const load = plugin.load as any;
    const clientEntryCode = load('\0virtual:reknew/client-entry');
    expect(clientEntryCode).toContain('hydrateClient');
    expect(clientEntryCode).toContain('RouterRoot');

    const routesCode = load('\0virtual:reknew/routes');
    expect(routesCode).toContain('export default');
    expect(routesCode).toContain('match(');

    const middleware = mockMiddlewares[0];
    expect(middleware).toBeDefined();

    const headersWritten: Record<string, string> = {};
    let writtenBody = '';
    const mockRes = {
      statusCode: 200,
      statusMessage: 'OK',
      setHeader: (k: string, v: string) => {
        headersWritten[k.toLowerCase()] = v;
      },
      // biome-ignore lint/suspicious/noExplicitAny: mock chunk
      write: (chunk: any) => {
        writtenBody += chunk.toString();
      },
      // biome-ignore lint/suspicious/noExplicitAny: mock chunk
      end: (finalChunk?: any) => {
        if (finalChunk) writtenBody += finalChunk.toString();
      },
    };

    let nextCalled = false;
    await middleware?.(
      {
        url: '/_reknew/loader/unknown_loader?k=v',
        method: 'GET',
        headers: { host: 'localhost:5173' },
      },
      mockRes,
      () => {
        nextCalled = true;
      },
    );

    expect(mockRes.statusCode).toBe(404);
    expect(nextCalled).toBe(false);
    expect(writtenBody).toBeDefined();
  });

  it('configures build.rollupOptions.input and manifest when index.html is absent', () => {
    const plugin = reknew();
    const configHook = plugin.config as (userConfig: {
      root?: string;
      build?: { manifest?: boolean; rollupOptions?: { input?: unknown } };
    }) => { build?: { manifest?: boolean; rollupOptions?: { input?: unknown } } } | undefined;

    expect(typeof configHook).toBe('function');

    const result = configHook({
      root: '/non/existent/path/without/index/html',
    });

    expect(result).toBeDefined();
    expect(result?.build?.rollupOptions?.input).toBe('virtual:reknew/client-entry');
    expect(result?.build?.manifest).toBe(true);

    const userDefinedInputResult = configHook({
      root: '/non/existent/path/without/index/html',
      build: {
        rollupOptions: {
          input: 'src/custom-entry.ts',
        },
      },
    });

    expect(userDefinedInputResult).toBeUndefined();
  });

  it('auto-loads reknew.config from projectRoot and merges security.serverOnlyPackages with plugin options', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-config-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(
      join(tempDir, 'reknew.config.mjs'),
      `export default {
  mode: 'stateful',
  security: {
    secrets: ['config-file-secret'],
    serverOnlyPackages: ['config-secret-sdk'],
  },
};`,
    );

    try {
      const plugin = reknew({
        security: {
          serverOnlyPackages: ['plugin-secret-sdk'],
        },
      });
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const resolve = plugin.resolveId as (
        source: string,
        importer: string | undefined,
        options?: { ssr?: boolean },
      ) => unknown;

      expect(() => resolve('config-secret-sdk', '/src/app/page.tsx', { ssr: false })).toThrowError(
        /Server-only package "config-secret-sdk" cannot be imported in client code/,
      );
      expect(() => resolve('plugin-secret-sdk', '/src/app/page.tsx', { ssr: false })).toThrowError(
        /Server-only package "plugin-secret-sdk" cannot be imported in client code/,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
