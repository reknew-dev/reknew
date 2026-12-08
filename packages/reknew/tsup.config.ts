import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: {
      index: 'src/index.ts',
      server: 'src/server/index.ts',
      vite: 'src/compiler/index.ts',
      types: 'src/types.ts',
    },
    format: ['esm'],
    target: 'es2022',
    dts: {
      compilerOptions: {
        ignoreDeprecations: '6.0',
      },
    },
    clean: false,
    sourcemap: false,
    treeshake: true,
    splitting: false,
    removeNodeProtocol: false,
    external: ['reknew', 'react', 'react-dom', 'vite', '@vercel/nft'],
  },
  {
    entry: {
      cli: 'src/cli.ts',
    },
    format: ['esm'],
    target: 'es2022',
    dts: false,
    clean: false,
    sourcemap: false,
    treeshake: true,
    splitting: false,
    removeNodeProtocol: false,
    banner: {
      js: '#!/usr/bin/env node',
    },
    external: [
      'reknew',
      'reknew/server',
      'reknew/vite',
      'react',
      'react-dom',
      'vite',
      '@vercel/nft',
    ],
  },
]);
