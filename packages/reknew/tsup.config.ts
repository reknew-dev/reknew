import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    server: 'src/server/index.ts',
    vite: 'src/compiler/index.ts',
    types: 'src/types.ts',
  },
  format: ['esm'],
  target: 'es2022',
  dts: true,
  clean: true,
  sourcemap: true,
  treeshake: true,
  splitting: false,
  removeNodeProtocol: false,
  external: ['reknew', 'react', 'react-dom', 'vite'],
});
