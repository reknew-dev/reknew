import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  generateRouteManifest,
  matchApiRoute,
  scanApiRouteTree,
} from '../../packages/reknew/src/compiler';

const tempDirs: string[] = [];

function createTempProject(): { root: string; appDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'reknew-api-routes-'));
  tempDirs.push(root);
  const appDir = join(root, 'app');
  mkdirSync(appDir, { recursive: true });
  return { root, appDir };
}

function writeProjectFile(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(join(fullPath, '..'), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('compiler API route scanner and matcher', () => {
  it('scans only app/ route modules and sorts them by specificity', () => {
    const { root, appDir } = createTempProject();
    writeProjectFile(
      root,
      'app/api/posts/[...path]/route.ts',
      'export const GET = () => new Response("c");',
    );
    writeProjectFile(
      root,
      'app/api/posts/[id]/route.ts',
      'export const GET = () => new Response("p");',
    );
    writeProjectFile(
      root,
      'app/api/posts/latest/route.ts',
      'export const GET = () => new Response("l");',
    );
    writeProjectFile(
      root,
      'app/api/health/route.ts',
      'export const GET = () => new Response("ok");',
    );
    writeProjectFile(
      root,
      'src/api/ignored/route.ts',
      'export const GET = () => new Response("no");',
    );

    const scanned = scanApiRouteTree(appDir, root);
    expect(scanned.map((r) => r.path)).toEqual([
      '/api/health',
      '/api/posts/latest',
      '/api/posts/:id',
      '/api/posts/*path',
    ]);
    expect(scanned.map((r) => r.routeFile)).toEqual([
      'app/api/health/route.ts',
      'app/api/posts/latest/route.ts',
      'app/api/posts/[id]/route.ts',
      'app/api/posts/[...path]/route.ts',
    ]);
  });

  it('matches API routes with matchApiRoute and decodes dynamic and catch-all URI params', () => {
    const { root, appDir } = createTempProject();
    writeProjectFile(
      root,
      'app/api/health/route.ts',
      'export const GET = () => new Response("ok");',
    );
    writeProjectFile(
      root,
      'app/api/posts/[id]/route.ts',
      'export const GET = () => new Response("p");',
    );
    writeProjectFile(
      root,
      'app/api/files/[...path]/route.ts',
      'export const GET = () => new Response("f");',
    );

    const manifest = generateRouteManifest(appDir, root);

    const healthMatch = matchApiRoute(manifest, '/api/health');
    expect(healthMatch?.route.path).toBe('/api/health');
    expect(healthMatch?.params).toEqual({});

    const postMatch = matchApiRoute(manifest, '/api/posts/123');
    expect(postMatch?.route.path).toBe('/api/posts/:id');
    expect(postMatch?.params).toEqual({ id: '123' });

    const fileMatch = matchApiRoute(manifest, '/api/files/a/b%20c.txt');
    expect(fileMatch?.route.path).toBe('/api/files/*path');
    expect(fileMatch?.params).toEqual({ path: 'a/b c.txt' });

    expect(matchApiRoute(manifest, '/api/missing')).toBeNull();
  });

  it('throws when a page route and an API route share the same path', () => {
    const { root, appDir } = createTempProject();
    writeProjectFile(
      root,
      'app/api/posts/page.tsx',
      'export default function Page() { return null; }',
    );
    writeProjectFile(
      root,
      'app/api/posts/route.ts',
      'export const GET = () => new Response("api");',
    );

    expect(() => generateRouteManifest(appDir, root)).toThrow(
      /Route path conflict at "\/api\/posts": cannot define both page \("app\/api\/posts\/page\.tsx"\) and API route \("app\/api\/posts\/route\.ts"\)\./,
    );
  });

  it('throws when duplicate API routes resolve to the same path across route groups', () => {
    const { root, appDir } = createTempProject();
    writeProjectFile(
      root,
      'app/(v1)/api/health/route.ts',
      'export const GET = () => new Response("v1");',
    );
    writeProjectFile(
      root,
      'app/(v2)/api/health/route.ts',
      'export const GET = () => new Response("v2");',
    );

    expect(() => generateRouteManifest(appDir, root)).toThrow(
      /Duplicate API route path "\/api\/health" defined by/,
    );
  });
});
