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
});
