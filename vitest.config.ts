import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

if (!('groupBy' in Map)) {
  (Map as unknown as { groupBy: unknown }).groupBy = <K, T>(
    items: Iterable<T>,
    keySelector: (item: T, index: number) => K,
  ): Map<K, T[]> => {
    const map = new Map<K, T[]>();
    let index = 0;
    for (const item of items) {
      const key = keySelector(item, index++);
      const list = map.get(key);
      if (list) {
        list.push(item);
      } else {
        map.set(key, [item]);
      }
    }
    return map;
  };
}

if (!('groupBy' in Object)) {
  (Object as unknown as { groupBy: unknown }).groupBy = <K extends PropertyKey, T>(
    items: Iterable<T>,
    keySelector: (item: T, index: number) => K,
  ): Record<K, T[]> => {
    const result = Object.create(null) as Record<K, T[]>;
    let index = 0;
    for (const item of items) {
      const key = keySelector(item, index++);
      const existing = result[key];
      if (existing) {
        existing.push(item);
      } else {
        result[key] = [item];
      }
    }
    return result;
  };
}

export default defineConfig({
  resolve: {
    alias: [
      {
        find: 'reknew/server',
        replacement: resolve(import.meta.dirname, './packages/reknew/src/server/index.ts'),
      },
      {
        find: 'reknew/vite',
        replacement: resolve(import.meta.dirname, './packages/reknew/src/compiler/index.ts'),
      },
      {
        find: 'reknew/types',
        replacement: resolve(import.meta.dirname, './packages/reknew/src/types.ts'),
      },
      {
        find: /^reknew$/,
        replacement: resolve(import.meta.dirname, './packages/reknew/src/index.ts'),
      },
    ],
  },
  test: {
    include: ['tests/**/*.{test,spec}.{ts,tsx}'],
    exclude: ['tests/playwright/**', '**/node_modules/**'],
    environment: 'happy-dom',
    setupFiles: ['./tests/setup-integrity-gate.ts'],
  },
});
