import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertClientBoundary,
  isNodeBuiltin,
  isServerOnlyModule,
  reknew,
} from '../../packages/reknew/src/compiler/vite-plugin';

describe('Environment boundary guard', () => {
  it('identifies Node.js built-in modules with and without node: prefix', () => {
    expect(isNodeBuiltin('fs')).toBe(true);
    expect(isNodeBuiltin('node:fs')).toBe(true);
    expect(isNodeBuiltin('node:fs/promises')).toBe(true);
    expect(isNodeBuiltin('path')).toBe(true);
    expect(isNodeBuiltin('node:crypto')).toBe(true);
    expect(isNodeBuiltin('child_process')).toBe(true);

    expect(isNodeBuiltin('react')).toBe(false);
    expect(isNodeBuiltin('reknew')).toBe(false);
    expect(isNodeBuiltin('./db.server')).toBe(false);
  });

  it('identifies server-only modules by file convention and configured packages', () => {
    const serverOnlyPackages = ['marked', '@prisma/client'];

    expect(isServerOnlyModule('db.server.ts', serverOnlyPackages)).toBe(true);
    expect(isServerOnlyModule('/src/shared/lib/db.server.tsx', serverOnlyPackages)).toBe(true);
    expect(isServerOnlyModule('auth.server.js', serverOnlyPackages)).toBe(true);
    expect(isServerOnlyModule('node:fs', serverOnlyPackages)).toBe(true);
    expect(isServerOnlyModule('marked', serverOnlyPackages)).toBe(true);
    expect(isServerOnlyModule('@prisma/client', serverOnlyPackages)).toBe(true);

    expect(isServerOnlyModule('/src/pages/page.tsx', serverOnlyPackages)).toBe(false);
    expect(isServerOnlyModule('react', serverOnlyPackages)).toBe(false);
    expect(isServerOnlyModule('zod', serverOnlyPackages)).toBe(false);
  });

  it('throws compile-time error when server-only file or package is imported in client mode', () => {
    const serverOnlyPackages = ['marked'];

    expect(() =>
      assertClientBoundary('/src/db.server.ts', '/src/component.tsx', {
        ssr: false,
        serverOnlyPackages,
      }),
    ).toThrow(/Server-only module.*db\.server\.ts.*cannot be imported in client code/);

    expect(() =>
      assertClientBoundary('node:fs', '/src/component.tsx', {
        ssr: false,
        serverOnlyPackages,
      }),
    ).toThrow(/Node\.js built-in module.*node:fs.*cannot be imported in client code/);

    expect(() =>
      assertClientBoundary('marked', '/src/component.tsx', {
        ssr: false,
        serverOnlyPackages,
      }),
    ).toThrow(/Server-only package.*marked.*cannot be imported in client code/);
  });

  it('allows server-only modules and packages when ssr is true', () => {
    const serverOnlyPackages = ['marked'];

    expect(() =>
      assertClientBoundary('/src/db.server.ts', '/src/loader.ts', {
        ssr: true,
        serverOnlyPackages,
      }),
    ).not.toThrow();

    expect(() =>
      assertClientBoundary('node:fs', '/src/loader.ts', {
        ssr: true,
        serverOnlyPackages,
      }),
    ).not.toThrow();

    expect(() =>
      assertClientBoundary('marked', '/src/loader.ts', {
        ssr: true,
        serverOnlyPackages,
      }),
    ).not.toThrow();
  });

  it('allows .server.ts files that declare serverLoader or serverAction while blocking pure .server.ts files on disk', () => {
    const tempDir = join(tmpdir(), `reknew-boundary-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });

    const pureDbPath = join(tempDir, 'db.server.ts');
    writeFileSync(pureDbPath, 'export const db = { query: () => {} };');

    const rpcModelPath = join(tempDir, 'article.server.ts');
    writeFileSync(
      rpcModelPath,
      'import { serverLoader } from "reknew"; export const articleLoader = serverLoader(async () => ({}));',
    );

    const importerPath = join(tempDir, 'page.tsx');

    try {
      expect(() => assertClientBoundary('./db.server', importerPath, { ssr: false })).toThrow(
        /Server-only module.*db\.server.*cannot be imported in client code/,
      );

      expect(() =>
        assertClientBoundary('./article.server', importerPath, { ssr: false }),
      ).not.toThrow();

      const blogPagePath = resolve(__dirname, '../../examples/basic-blog/app/page.tsx');
      expect(() =>
        assertClientBoundary('../src/entities/article/model/article.server', blogPagePath, {
          ssr: false,
        }),
      ).not.toThrow();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('strips query/hash before boundary checks, blocks reknew/server & reknew/vite, resolves aliases, and uses AST check', () => {
    const tempDir = join(tmpdir(), `reknew-boundary-adv-${Date.now()}`);
    mkdirSync(join(tempDir, 'src/entities'), { recursive: true });

    writeFileSync(
      join(tempDir, 'src/entities/comment-only.server.ts'),
      '// serverLoader\nexport const secret = 1;',
    );
    writeFileSync(
      join(tempDir, 'src/entities/rpc.server.ts'),
      'import { serverLoader } from "reknew"; export const l = serverLoader(async () => 1);',
    );

    const importerPath = join(tempDir, 'src/page.tsx');

    try {
      expect(() => assertClientBoundary('node:fs?raw', importerPath, { ssr: false })).toThrow(
        /Node\.js built-in module/,
      );
      expect(() =>
        assertClientBoundary('marked?v=1#hash', importerPath, {
          ssr: false,
          serverOnlyPackages: ['marked'],
        }),
      ).toThrow(/Server-only package/);
      expect(() => assertClientBoundary('reknew/server', importerPath, { ssr: false })).toThrow(
        /Server-only package/,
      );
      expect(() => assertClientBoundary('reknew/vite', importerPath, { ssr: false })).toThrow(
        /Server-only package/,
      );
      expect(() =>
        assertClientBoundary('./entities/comment-only.server', importerPath, { ssr: false }),
      ).toThrow(/Server-only module/);

      expect(() =>
        assertClientBoundary('@/entities/rpc.server', importerPath, {
          ssr: false,
          projectRoot: tempDir,
          aliases: { '@': join(tempDir, 'src') },
        }),
      ).not.toThrow();

      for (const query of ['?raw', '?url', '?inline', '?worker']) {
        expect(() =>
          assertClientBoundary(`@/entities/rpc.server${query}`, importerPath, {
            ssr: false,
            projectRoot: tempDir,
            aliases: { '@': join(tempDir, 'src') },
          }),
        ).toThrow(/Server-only module/);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('blocks client non-RPC value imports from .server modules at transform time while allowing type, loader, action, and tag imports', async () => {
    const tempDir = join(tmpdir(), `reknew-boundary-rpc-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });

    const serverFile = join(tempDir, 'article.server.ts');
    writeFileSync(
      serverFile,
      [
        "import { serverLoader, createTag } from 'reknew';",
        'export type Post = { id: string };',
        'export const mockDb = { a: 1 };',
        "export const ArticleTag = createTag('article');",
        "export const articleLoader = serverLoader(async () => ({ ok: true }), { scope: 'public' });",
      ].join('\n'),
    );

    const plugin = reknew();
    if (typeof plugin.configResolved === 'function') {
      await plugin.configResolved.call(
        {} as never,
        {
          root: tempDir,
          command: 'serve',
          mode: 'development',
          resolve: { alias: [] },
        } as never,
      );
    }

    const transformHook = plugin.transform;
    const runTransform = (code: string, id: string) => {
      if (typeof transformHook === 'function') {
        return transformHook.call({} as never, code, id, { ssr: false } as never);
      }
      if (transformHook && typeof transformHook === 'object' && 'handler' in transformHook) {
        return transformHook.handler.call({} as never, code, id, { ssr: false } as never);
      }
      throw new Error('Missing transform hook');
    };

    try {
      const pageId = join(tempDir, 'page.tsx');
      expect(() =>
        runTransform(
          "import { mockDb } from './article.server';\nexport default function Page() { return String(mockDb.a); }",
          pageId,
        ),
      ).toThrow(/cannot import non-RPC export "mockDb" from server module/);

      expect(() =>
        runTransform(
          "import type { Post } from './article.server';\nimport { articleLoader, ArticleTag } from './article.server';\nexport default function Page() { return { articleLoader, ArticleTag }; }",
          pageId,
        ),
      ).not.toThrow();

      expect(() => runTransform("export { mockDb } from './article.server';", pageId)).toThrow(
        /cannot re-export non-RPC export "mockDb" from server module/,
      );

      expect(() => runTransform("export * from './article.server';", pageId)).toThrow(
        /cannot re-export "\*" from server module/,
      );

      expect(() =>
        runTransform("export { articleLoader, ArticleTag } from './article.server';", pageId),
      ).not.toThrow();

      expect(() =>
        runTransform("export type { Post } from './article.server';", pageId),
      ).not.toThrow();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
