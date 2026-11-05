import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(
  readFileSync(new URL('../../packages/reknew/package.json', import.meta.url), 'utf8'),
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
});
