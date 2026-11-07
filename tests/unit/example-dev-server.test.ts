import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';

describe('Vite dev server SSR integration for example projects', () => {
  beforeAll(() => {
    const distVite = resolve(__dirname, '../../packages/reknew/dist/vite.js');
    if (!existsSync(distVite)) {
      execSync('pnpm --filter reknew build', {
        cwd: resolve(__dirname, '../..'),
        stdio: 'ignore',
      });
    }
  });

  it('serves basic-blog root and dynamic post pages via SSR with 200 OK', async () => {
    const root = resolve(__dirname, '../../examples/basic-blog');
    const server = await createServer({
      root,
      server: { port: 5210 },
      logLevel: 'silent',
    });
    await server.listen();

    try {
      const resHome = await fetch('http://localhost:5210/', {
        headers: { accept: 'text/html' },
      });
      expect(resHome.status).toBe(200);
      const htmlHome = await resHome.text();
      expect(htmlHome).toContain('Latest Posts');
      expect(htmlHome).toContain('__REKNEW_CACHE__');

      const resPost = await fetch('http://localhost:5210/posts/1', {
        headers: { accept: 'text/html' },
      });
      expect(resPost.status).toBe(200);
      const htmlPost = await resPost.text();
      expect(htmlPost).toContain('Welcome to Reknew');
      expect(htmlPost).toContain('<title>Welcome to Reknew | Reknew Blog</title>');
    } finally {
      await server.close();
    }
  });

  it('serves fsd-ecommerce home and cart pages via SSR with 200 OK', async () => {
    const root = resolve(__dirname, '../../examples/fsd-ecommerce');
    const server = await createServer({
      root,
      server: { port: 5211 },
      logLevel: 'silent',
    });
    await server.listen();

    try {
      const resHome = await fetch('http://localhost:5211/', {
        headers: { accept: 'text/html' },
      });
      expect(resHome.status).toBe(200);
      const htmlHome = await resHome.text();
      expect(htmlHome).toContain('Reknew Shop');
      expect(htmlHome).toContain('Featured Products');

      const resCart = await fetch('http://localhost:5211/cart', {
        headers: { accept: 'text/html' },
      });
      expect(resCart.status).toBe(200);
      const htmlCart = await resCart.text();
      expect(htmlCart).toContain('Cart');
    } finally {
      await server.close();
    }
  });
});
