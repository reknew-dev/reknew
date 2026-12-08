import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

const reknewPkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '../reknew/package.json');
const reknewPkg = JSON.parse(readFileSync(reknewPkgPath, 'utf8')) as { version: string };

export default defineConfig({
  entry: {
    index: 'src/index.ts',
  },
  format: ['esm'],
  target: 'es2022',
  dts: false,
  clean: true,
  sourcemap: false,
  treeshake: true,
  splitting: false,
  removeNodeProtocol: false,
  define: {
    'process.env.REKNEW_VERSION': JSON.stringify(reknewPkg.version),
  },
  banner: {
    js: '#!/usr/bin/env node',
  },
});
