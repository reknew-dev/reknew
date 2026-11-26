import { resolve } from 'node:path';
import reknew from 'reknew/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [reknew()],
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
});
