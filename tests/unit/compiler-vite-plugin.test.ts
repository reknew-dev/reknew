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

  it('attaches SSR and RPC middleware in configureServer hook', () => {
    const plugin = reknew();
    const mockMiddlewares: Array<(req: any, res: any, next: () => void) => void> = [];
    const mockServer = {
      middlewares: {
        use: (fn: any) => mockMiddlewares.push(fn),
      },
      watcher: {
        on: () => {},
      },
    };

    // biome-ignore lint/suspicious/noExplicitAny: mock ViteDevServer
    (plugin.configureServer as any)?.(mockServer);

    expect(mockMiddlewares.length).toBeGreaterThan(0);
  });
});
