import { defineConfig } from 'tsup';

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
  banner: {
    js: '#!/usr/bin/env node',
  },
});
