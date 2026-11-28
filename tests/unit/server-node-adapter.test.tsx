import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createNodeHandler,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/index';
import type { RouteManifest } from '../../packages/reknew/src/types';

const nodeGreetingLoader = serverLoader(async () => ({ message: 'Node Hello' }), {
  id: 'nodeGreetingLoader',
  scope: 'public',
  serverStaleTime: 60_000,
});

const nodeUpdateAction = serverAction(async (args: { text: string }) => ({ saved: args.text }), {
  id: 'nodeUpdateAction',
});

function NodeHomePage() {
  const greeting = nodeGreetingLoader.read({});
  return React.createElement('h1', null, greeting.message);
}

describe('Node.js production HTTP and static asset adapter', () => {
  let tempRoot = '';
  let clientDistDir = '';
  let server: Server;
  let baseUrl = '';
  let port = 0;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'reknew-node-adapter-'));
    clientDistDir = join(tempRoot, 'client');
    mkdirSync(join(clientDistDir, 'assets'), { recursive: true });
    writeFileSync(join(tempRoot, 'secret.txt'), 'TOP_SECRET_VALUE', 'utf8');
    writeFileSync(
      join(clientDistDir, 'assets', 'app-abc123.js'),
      'console.log("reknew-client");',
      'utf8',
    );
    writeFileSync(
      join(clientDistDir, 'assets', 'style-def456.css'),
      'body { color: #111; }',
      'utf8',
    );

    const manifest: RouteManifest = {
      routes: [
        {
          id: 'node-home',
          pattern: '/',
          component: NodeHomePage,
          loaders: [nodeGreetingLoader],
        },
      ],
      match: (pathname: string) =>
        pathname === '/'
          ? {
              id: 'node-home',
              pattern: '/',
              params: {},
              component: NodeHomePage,
              loaders: [nodeGreetingLoader],
            }
          : null,
    };

    const handler = createNodeHandler({
      manifest,
      loaders: { nodeGreetingLoader },
      actions: { nodeUpdateAction },
      clientDistDir,
      viteManifest: {
        'virtual:reknew/client-entry': {
          file: 'assets/app-abc123.js',
          css: ['assets/style-def456.css'],
          isEntry: true,
        },
      },
      secrets: ['node-adapter-secret'],
    });

    server = createServer((req, res) => {
      void handler(req, res);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          port = addr.port;
          baseUrl = `http://127.0.0.1:${port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('serves hashed static assets with immutable Cache-Control headers', async () => {
    const res = await fetch(`${baseUrl}/assets/app-abc123.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('javascript');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await res.text()).toBe('console.log("reknew-client");');
  });

  it('blocks path traversal attempts escaping clientDistDir with 404', async () => {
    const rawResult = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path: '/../secret.txt',
          method: 'GET',
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });

    expect(rawResult.statusCode).toBe(404);
    expect(rawResult.body).not.toContain('TOP_SECRET_VALUE');
  });

  it('streams SSR HTML with Vite manifest stylesheet and bootstrap module', async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('<link rel="stylesheet" href="/assets/style-def456.css"');
    expect(html).toContain('/assets/app-abc123.js');
    expect(html).toContain('Node Hello');
  });

  it('dispatches public loader and server action endpoints over HTTP', async () => {
    const loaderRes = await fetch(
      `${baseUrl}/_reknew/loader/nodeGreetingLoader?args=${encodeURIComponent('{}')}`,
    );
    expect(loaderRes.status).toBe(200);
    const loaderBody = (await loaderRes.json()) as { data?: { message: string } };
    expect(loaderBody.data?.message).toBe('Node Hello');

    const actionRes = await fetch(`${baseUrl}/_reknew/action/nodeUpdateAction`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-reknew-request': '1',
      },
      body: JSON.stringify({ args: { text: 'updated' } }),
    });
    expect(actionRes.status).toBe(200);
    const actionBody = (await actionRes.json()) as { actionResult?: { saved: string } };
    expect(actionBody.actionResult).toEqual({ saved: 'updated' });
  });
});
