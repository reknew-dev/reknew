import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

async function startExampleServer(exampleDir: string): Promise<{
  server: ViteDevServer;
  baseUrl: string;
}> {
  const root = resolve(process.cwd(), exampleDir);
  const server = await createServer({
    root,
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'silent',
  });
  await server.listen();
  const address = server.httpServer?.address() as AddressInfo | null;
  if (!address || typeof address.port !== 'number') {
    await server.close();
    throw new Error(`Failed to resolve listening port for ${exampleDir}`);
  }
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

test.describe('Playwright Chromium E2E smoke tests for example apps', () => {
  test.beforeAll(() => {
    const distVite = resolve(process.cwd(), 'packages/reknew/dist/vite.js');
    if (!existsSync(distVite)) {
      execSync('pnpm --filter reknew build', {
        cwd: process.cwd(),
        stdio: 'ignore',
      });
    }
  });

  test('examples/basic-blog supports SSR hard load, CSR soft navigation, and optimistic like action', async ({
    page,
  }) => {
    const { server, baseUrl } = await startExampleServer('examples/basic-blog');
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    try {
      await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
      await expect(page.getByRole('heading', { name: 'Latest Posts' })).toBeVisible();

      await page.evaluate(() => {
        (window as unknown as { __REKNEW_CSR_MARKER__?: string }).__REKNEW_CSR_MARKER__ = 'alive';
      });

      await page.getByRole('link', { name: 'Welcome to Reknew' }).click();
      await page.waitForURL('**/posts/1');
      await expect(page.getByTestId('post-detail')).toBeVisible();
      await expect(page).toHaveTitle('Welcome to Reknew | Reknew Blog');

      const markerAfterNav = await page.evaluate(
        () => (window as unknown as { __REKNEW_CSR_MARKER__?: string }).__REKNEW_CSR_MARKER__,
      );
      expect(markerAfterNav).toBe('alive');

      const likeButton = page.getByTestId('like-button');
      const beforeText = (await likeButton.textContent()) ?? '';
      const beforeMatch = beforeText.match(/Like \((\d+)\)/);
      const beforeCount = Number(beforeMatch?.[1] ?? '0');

      await likeButton.click();
      await expect(likeButton).toHaveText(`Like (${beforeCount + 1})`);
      await expect(likeButton).toBeEnabled();
      await expect(likeButton).toHaveText(`Like (${beforeCount + 1})`);

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test('examples/fsd-ecommerce hydrates SHELL streaming without duplicate private-batch requests and navigates to cart', async ({
    page,
  }) => {
    const { server, baseUrl } = await startExampleServer('examples/fsd-ecommerce');
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const privateBatchRequests: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/_reknew/private-batch') {
        privateBatchRequests.push(req.url());
      }
    });

    try {
      await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
      await expect(page.getByRole('heading', { name: 'Featured Products' })).toBeVisible();
      await expect(page.getByTestId('user-banner')).toHaveText('Hello, Antigravity User (Member)');
      expect(privateBatchRequests).toEqual([]);

      await page.getByRole('link', { name: 'Go to Cart' }).click();
      await page.waitForURL('**/cart');
      await expect(page.getByTestId('cart-page')).toBeVisible();
      await expect(
        page.getByRole('heading', { name: 'Your Cart (Antigravity User)' }),
      ).toBeVisible();

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test('examples/basic-blog hydrates 404 page and recovers to home via Link without page errors', async ({
    page,
  }) => {
    const { server, baseUrl } = await startExampleServer('examples/basic-blog');
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().includes('status of 404')) {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    try {
      const res = await page.goto(`${baseUrl}/non-existent-post-page`, {
        waitUntil: 'networkidle',
      });
      expect(res?.status()).toBe(404);
      await expect(page.getByTestId('not-found-page')).toBeVisible();
      await expect(page.getByTestId('not-found-page')).toContainText('404 - Post Not Found');

      await page.getByRole('link', { name: 'Back to Home' }).click();
      await page.waitForURL(`${baseUrl}/`);
      await expect(page.getByRole('heading', { name: 'Latest Posts' })).toBeVisible();

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
