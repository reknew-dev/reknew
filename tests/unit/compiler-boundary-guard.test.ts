import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertClientBoundary,
  isNodeBuiltin,
  isServerOnlyModule,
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
});
