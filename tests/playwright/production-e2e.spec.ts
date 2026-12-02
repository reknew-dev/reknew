import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate free TCP port')));
        return;
      }
      const allocatedPort = addr.port;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolvePort(allocatedPort);
      });
    });
  });
}

async function waitForServerReady(
  healthUrl: string,
  child: ChildProcess,
  getLogs: () => string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `reknew start exited prematurely with code ${child.exitCode}.\nLogs:\n${getLogs()}`,
      );
    }
    try {
      const res = await fetch(healthUrl);
      if (res.ok) {
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for production server at ${healthUrl}.\nLogs:\n${getLogs()}`);
}

function stopChildProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolveStop) => {
    if (child.exitCode !== null || child.killed) {
      resolveStop();
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolveStop();
    }, 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill('SIGTERM');
  });
}

function createProductionFixtureApp(repoRoot: string): string {
  const playwrightDir = resolve(repoRoot, 'tests/playwright');
  const fixtureDir = mkdtempSync(join(playwrightDir, '.tmp-prod-'));

  mkdirSync(join(fixtureDir, 'node_modules'), { recursive: true });
  symlinkSync(
    resolve(repoRoot, 'packages/reknew'),
    join(fixtureDir, 'node_modules/reknew'),
    'junction',
  );

  mkdirSync(join(fixtureDir, 'app/about'), { recursive: true });
  mkdirSync(join(fixtureDir, 'app/upload'), { recursive: true });
  mkdirSync(join(fixtureDir, 'app/api/health'), { recursive: true });
  mkdirSync(join(fixtureDir, 'src/model'), { recursive: true });

  writeFileSync(
    join(fixtureDir, 'package.json'),
    JSON.stringify(
      {
        name: 'reknew-prod-e2e-fixture',
        private: true,
        type: 'module',
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'vite.config.ts'),
    [
      "import reknew from 'reknew/vite';",
      "import { defineConfig } from 'vite';",
      '',
      'export default defineConfig({',
      '  plugins: [reknew()],',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/middleware.ts'),
    [
      "import type { MiddlewareContext } from 'reknew/types';",
      '',
      "export const config = { matcher: ['/api/:path*', '/upload', '/'] };",
      '',
      'export default async function middleware(_request: Request, { next }: MiddlewareContext) {',
      '  const res = await next();',
      '  const headers = new Headers(res.headers);',
      "  headers.set('X-Reknew-Mw', '1');",
      '  return new Response(res.body, {',
      '    status: res.status,',
      '    statusText: res.statusText,',
      '    headers,',
      '  });',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/api/health/route.ts'),
    [
      'export async function GET() {',
      "  return Response.json({ ok: true, mode: 'production' });",
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'src/model/data.server.ts'),
    [
      "import { createTag, serverAction, serverLoader } from 'reknew';",
      '',
      "export const CatalogTag = createTag(() => 'prod-catalog');",
      '',
      'export const catalogLoader = serverLoader(',
      '  async () => [',
      "    { id: 'c1', name: 'Production Keyboard' },",
      "    { id: 'c2', name: 'Production Monitor' },",
      '  ],',
      '  {',
      "    scope: 'public',",
      '    cacheTag: () => [CatalogTag()],',
      '    serverStaleTime: 600_000,',
      '    staleTime: 60_000,',
      '  },',
      ');',
      '',
      'export const userBannerLoader = serverLoader(',
      '  async () => {',
      '    await new Promise((r) => setTimeout(r, 25));',
      "    return { name: 'Prod Member', tier: 'Pro' };",
      '  },',
      '  {',
      "    scope: 'private',",
      '    staleTime: 5_000,',
      '  },',
      ');',
      '',
      'export const uploadFileAction = serverAction(async (formData: FormData) => {',
      "  const note = String(formData.get('note') ?? '');",
      "  const file = formData.get('file');",
      "  const fileName = file instanceof File ? file.name : '';",
      '  const fileSize = file instanceof File ? file.size : 0;',
      '  return { note, fileName, fileSize };',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/layout.tsx'),
    [
      "import type { ReactNode } from 'react';",
      "import { Link } from 'reknew';",
      '',
      'export default function RootLayout({ children }: { children: ReactNode }) {',
      '  return (',
      '    <div data-testid="prod-layout">',
      '      <nav>',
      '        <Link to="/">Home</Link>',
      "        {' | '}",
      '        <Link to="/about">About</Link>',
      "        {' | '}",
      '        <Link to="/upload">Upload</Link>',
      '      </nav>',
      '      <main>{children}</main>',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/not-found.tsx'),
    [
      "import { Link } from 'reknew';",
      '',
      'export default function NotFound() {',
      '  return (',
      '    <div data-testid="prod-not-found">',
      '      <h1>404 - Page Not Found</h1>',
      '      <Link to="/">Back to Home</Link>',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/error.tsx'),
    [
      'export default function ErrorPage({ error, reset }: { error: unknown; reset: () => void }) {',
      '  return (',
      '    <div data-testid="prod-error">',
      '      <p>{String(error)}</p>',
      '      <button type="button" onClick={reset}>Retry</button>',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/page.tsx'),
    [
      "import { Suspense } from 'react';",
      "import { createHead } from 'reknew';",
      "import { catalogLoader, userBannerLoader } from '../src/model/data.server';",
      '',
      "export const head = createHead(() => ({ title: 'Home | Prod E2E' }));",
      '',
      'function PrivateBanner() {',
      '  const user = userBannerLoader.read({});',
      '  return <div data-testid="private-banner">{user.name} ({user.tier})</div>;',
      '}',
      '',
      'export default function HomePage() {',
      '  const items = catalogLoader.read({});',
      '  return (',
      '    <div data-testid="home-page">',
      '      <h1>Production Catalog</h1>',
      '      <Suspense fallback={<div data-testid="banner-skeleton">Loading banner...</div>}>',
      '        <PrivateBanner />',
      '      </Suspense>',
      '      <ul>',
      '        {items.map((item) => (',
      '          <li key={item.id}>{item.name}</li>',
      '        ))}',
      '      </ul>',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/about/page.tsx'),
    [
      "import { createHead } from 'reknew';",
      '',
      "export const head = createHead(() => ({ title: 'About | Prod E2E' }));",
      '',
      'export default function AboutPage() {',
      '  return <div data-testid="about-page"><h1>About Reknew Production</h1></div>;',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(fixtureDir, 'app/upload/page.tsx'),
    [
      "import { createHead, useAction } from 'reknew';",
      "import { uploadFileAction } from '../../src/model/data.server';",
      '',
      "export const head = createHead(() => ({ title: 'Upload | Prod E2E' }));",
      '',
      'export default function UploadPage() {',
      '  const { execute, data, isPending } = useAction(uploadFileAction);',
      '  return (',
      '    <div data-testid="upload-page">',
      '      <form',
      '        onSubmit={(e) => {',
      '          e.preventDefault();',
      '          void execute(new FormData(e.currentTarget));',
      '        }}',
      '      >',
      '        <input type="text" name="note" data-testid="note-input" defaultValue="" />',
      '        <input type="file" name="file" data-testid="file-input" />',
      '        <button type="submit" data-testid="upload-submit" disabled={isPending}>Upload</button>',
      '      </form>',
      '      {data ? (',
      '        <div data-testid="upload-result">',
      '          {data.note}|{data.fileName}|{data.fileSize}',
      '        </div>',
      '      ) : null}',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  return fixtureDir;
}

test.describe('Production reknew build + reknew start full-stack Chromium E2E', () => {
  test.describe.configure({ timeout: 60_000, mode: 'serial' });

  const repoRoot = process.cwd();
  const cliDistPath = resolve(repoRoot, 'packages/reknew/dist/cli.js');
  let fixtureDir = '';
  let serverProcess: ChildProcess | null = null;
  let baseUrl = '';
  let serverLogs = '';

  test.beforeAll(async () => {
    if (!existsSync(cliDistPath)) {
      execFileSync('pnpm', ['--filter', 'reknew', 'build'], {
        cwd: repoRoot,
        stdio: 'inherit',
      });
    }

    fixtureDir = createProductionFixtureApp(repoRoot);

    execFileSync(process.execPath, [cliDistPath, 'build'], {
      cwd: fixtureDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
      },
      stdio: 'pipe',
    });

    expect(existsSync(join(fixtureDir, 'dist/client/.vite/manifest.json'))).toBe(true);
    expect(existsSync(join(fixtureDir, 'dist/server/entry.js'))).toBe(true);

    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;

    serverProcess = spawn(
      process.execPath,
      [cliDistPath, 'start', '--port', String(port), '--host', '127.0.0.1'],
      {
        cwd: fixtureDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          REKNEW_SECRET: 'prod-e2e-test-secret-32-chars!!',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    serverProcess.stdout?.on('data', (chunk: Buffer) => {
      serverLogs += chunk.toString('utf8');
    });
    serverProcess.stderr?.on('data', (chunk: Buffer) => {
      serverLogs += chunk.toString('utf8');
    });

    await waitForServerReady(`${baseUrl}/api/health`, serverProcess, () => serverLogs);
  });

  test.afterAll(async () => {
    try {
      if (serverProcess) {
        await stopChildProcess(serverProcess);
        serverProcess = null;
      }
    } finally {
      if (fixtureDir) {
        rmSync(fixtureDir, { recursive: true, force: true });
      }
    }
  });

  test('serves API route with middleware header and immutable hashed static assets', async ({
    request,
  }) => {
    const apiRes = await request.get(`${baseUrl}/api/health`);
    expect(apiRes.status()).toBe(200);
    expect(apiRes.headers()['x-reknew-mw']).toBe('1');
    expect(await apiRes.json()).toEqual({ ok: true, mode: 'production' });

    const aboutRes = await request.get(`${baseUrl}/about`, {
      headers: { accept: 'text/html' },
    });
    expect(aboutRes.status()).toBe(200);
    expect(aboutRes.headers()['cache-control']).toContain('public');
    expect(aboutRes.headers()['cache-control']).toContain('s-maxage=');

    const aboutHtml = await aboutRes.text();
    const assetMatch = aboutHtml.match(/src="(\/assets\/[^"]+\.js)"/);
    expect(assetMatch?.[1]).toBeTruthy();

    const assetRes = await request.get(`${baseUrl}${assetMatch?.[1]}`);
    expect(assetRes.status()).toBe(200);
    expect(assetRes.headers()['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  test('hydrates SHELL streaming in minified React 19 production bundle with zero pageerrors and zero duplicate private-batch', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const privateBatchRequests: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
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

    const response = await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    expect(response?.status()).toBe(200);
    expect(response?.headers()['x-reknew-shell']).toBe('1');
    expect(response?.headers()['x-reknew-mw']).toBe('1');

    await expect(page.getByRole('heading', { name: 'Production Catalog' })).toBeVisible();
    await expect(page.getByText('Production Keyboard')).toBeVisible();
    await expect(page.getByTestId('private-banner')).toHaveText('Prod Member (Pro)');
    await expect(page).toHaveTitle('Home | Prod E2E');

    expect(privateBatchRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('navigates via CSR soft navigation and submits multipart FormData file upload action', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      (window as unknown as { __PROD_CSR_ALIVE__?: string }).__PROD_CSR_ALIVE__ = 'yes';
    });

    await page.getByRole('link', { name: 'About' }).click();
    await page.waitForURL(`${baseUrl}/about`);
    await expect(page.getByTestId('about-page')).toBeVisible();
    await expect(page).toHaveTitle('About | Prod E2E');

    await page.getByRole('link', { name: 'Upload' }).click();
    await page.waitForURL(`${baseUrl}/upload`);
    await expect(page.getByTestId('upload-page')).toBeVisible();

    const aliveAfterNav = await page.evaluate(
      () => (window as unknown as { __PROD_CSR_ALIVE__?: string }).__PROD_CSR_ALIVE__,
    );
    expect(aliveAfterNav).toBe('yes');

    await page.getByTestId('note-input').fill('release-note');
    await page.getByTestId('file-input').setInputFiles({
      name: 'hello.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('reknew-prod-upload', 'utf8'),
    });
    await page.getByTestId('upload-submit').click();

    await expect(page.getByTestId('upload-result')).toHaveText('release-note|hello.txt|18');
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('renders custom 404 page on hard load and recovers via CSR Link without errors', async ({
    page,
  }) => {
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

    const response = await page.goto(`${baseUrl}/does-not-exist`, { waitUntil: 'networkidle' });
    expect(response?.status()).toBe(404);
    await expect(page.getByTestId('prod-not-found')).toBeVisible();

    await page.evaluate(() => {
      (window as unknown as { __PROD_404_ALIVE__?: string }).__PROD_404_ALIVE__ = 'yes';
    });

    await page.getByRole('link', { name: 'Back to Home' }).click();
    await page.waitForURL(`${baseUrl}/`);
    await expect(page.getByTestId('home-page')).toBeVisible();

    const aliveAfterRecovery = await page.evaluate(
      () => (window as unknown as { __PROD_404_ALIVE__?: string }).__PROD_404_ALIVE__,
    );
    expect(aliveAfterRecovery).toBe('yes');

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
