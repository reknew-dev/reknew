import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      reknew: resolve(import.meta.dirname, './packages/reknew/src/index.ts'),
      'reknew/server': resolve(import.meta.dirname, './packages/reknew/src/server/index.ts'),
      'reknew/vite': resolve(import.meta.dirname, './packages/reknew/src/compiler/index.ts'),
      'reknew/types': resolve(import.meta.dirname, './packages/reknew/src/types.ts'),
    },
  },
  test: {
    include: ['tests/**/*.{test,spec}.{ts,tsx}'],
    environment: 'happy-dom',
    setupFiles: ['./tests/setup-integrity-gate.ts'],
  },
});
