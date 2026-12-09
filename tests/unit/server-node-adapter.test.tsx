// @vitest-environment node
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React, { Suspense } from 'react';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createNodeHandler,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/index';
import type { MatchedApiRoute, RouteManifest } from '../../packages/reknew/src/types';

const nodeApiHealthHandlers = {
  GET: () => Response.json({ status: 'healthy' }),
};

const nodeApiEchoHandlers = {
  POST: async (req: Request) => {
    const body = await req.json();
    return Response.json({ echoed: body }, { status: 201 });
  },
};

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

function sendHttpRequest(
  port: number,
  path: string,
  options?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options?.method ?? 'GET',
        headers: options?.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('Node.js production HTTP and static asset adapter', () => {
  let tempRoot = '';
  let clientDistDir = '';
  let server: Server;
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
    writeFileSync(
      join(clientDistDir, 'sw.js'),
      'self.addEventListener("fetch", () => {});',
      'utf8',
    );
    writeFileSync(join(clientDistDir, 'manifest.webmanifest'), '{"name":"Reknew App"}', 'utf8');
    writeFileSync(
      join(clientDistDir, 'assets', 'bundle-2kb.js'),
      'console.log("reknew-bundle");'.repeat(100),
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
    const res = await sendHttpRequest(port, '/assets/app-abc123.js');
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('javascript');
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(res.body).toBe('console.log("reknew-client");');
  });

  it('blocks path traversal attempts escaping clientDistDir with 404', async () => {
    const rawResult = await sendHttpRequest(port, '/../secret.txt');
    expect(rawResult.statusCode).toBe(404);
    expect(rawResult.body).not.toContain('TOP_SECRET_VALUE');
  });

  it('streams SSR HTML with Vite manifest stylesheet and bootstrap module', async () => {
    const res = await sendHttpRequest(port, '/');
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/html');
    expect(res.body).toContain('<link rel="stylesheet" href="/assets/style-def456.css"');
    expect(res.body).toContain('/assets/app-abc123.js');
    expect(res.body).toContain('Node Hello');
  });

  it('dispatches public loader and server action endpoints over HTTP', async () => {
    const loaderRes = await sendHttpRequest(
      port,
      `/_reknew/loader/nodeGreetingLoader?args=${encodeURIComponent('{}')}`,
    );
    expect(loaderRes.statusCode).toBe(200);
    const loaderBody = JSON.parse(loaderRes.body) as { data?: { message: string } };
    expect(loaderBody.data?.message).toBe('Node Hello');

    const actionRes = await sendHttpRequest(port, '/_reknew/action/nodeUpdateAction', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-reknew-request': '1',
      },
      body: JSON.stringify({ args: { text: 'updated' } }),
    });
    expect(actionRes.statusCode).toBe(200);
    const actionBody = JSON.parse(actionRes.body) as { actionResult?: { saved: string } };
    expect(actionBody.actionResult).toEqual({ saved: 'updated' });
  });

  it('blocks hidden dotfiles like /.vite/manifest.json in clientDistDir with 404', async () => {
    mkdirSync(join(clientDistDir, '.vite'), { recursive: true });
    writeFileSync(join(clientDistDir, '.vite', 'manifest.json'), '{"secret":true}', 'utf8');

    const res = await sendHttpRequest(port, '/.vite/manifest.json');
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('secret');
  });

  it('synchronizes Host header from X-Forwarded-Host under trustProxy so matching Origin succeeds and mismatched Origin returns 403', async () => {
    const proxyHandler = createNodeHandler({
      manifest: {
        routes: [],
        match: () => null,
      },
      loaders: { nodeGreetingLoader },
      actions: { nodeUpdateAction },
      secrets: ['node-adapter-secret'],
      trustProxy: true,
    });

    const proxyServer = createServer((req, res) => {
      void proxyHandler(req, res);
    });

    const proxyPort = await new Promise<number>((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => {
        const addr = proxyServer.address();
        resolve(addr && typeof addr === 'object' ? addr.port : 0);
      });
    });

    try {
      const okRes = await sendHttpRequest(proxyPort, '/_reknew/action/nodeUpdateAction', {
        method: 'POST',
        headers: {
          host: `127.0.0.1:${proxyPort}`,
          'x-forwarded-host': 'app.example.com',
          'x-forwarded-proto': 'https',
          origin: 'https://app.example.com',
          'content-type': 'application/json',
          'x-reknew-request': '1',
        },
        body: JSON.stringify({ args: { text: 'proxied' } }),
      });
      expect(okRes.statusCode).toBe(200);
      const okBody = JSON.parse(okRes.body) as { actionResult?: { saved: string } };
      expect(okBody.actionResult).toEqual({ saved: 'proxied' });

      const forbiddenRes = await sendHttpRequest(proxyPort, '/_reknew/action/nodeUpdateAction', {
        method: 'POST',
        headers: {
          host: `127.0.0.1:${proxyPort}`,
          'x-forwarded-host': 'app.example.com',
          'x-forwarded-proto': 'https',
          origin: 'https://evil.com',
          'content-type': 'application/json',
          'x-reknew-request': '1',
        },
        body: JSON.stringify({ args: { text: 'evil' } }),
      });
      expect(forbiddenRes.statusCode).toBe(403);
    } finally {
      await new Promise<void>((resolve) => {
        proxyServer.close(() => resolve());
      });
    }
  });

  it('returns 404 immediately for dotfiles like /.vite/manifest.json and /.env even with a catch-all SSR route', async () => {
    const catchAllHandler = createNodeHandler({
      manifest: {
        routes: [
          {
            id: 'catch-all',
            pattern: '.*',
            component: () => React.createElement('div', null, 'Catch-All SSR'),
            loaders: [],
          },
        ],
        match: () => ({
          id: 'catch-all',
          pattern: '.*',
          params: {},
          component: () => React.createElement('div', null, 'Catch-All SSR'),
          loaders: [],
        }),
      },
      loaders: {},
      actions: {},
      clientDistDir,
      secrets: ['node-catchall-secret'],
    });

    const catchAllServer = createServer((req, res) => {
      void catchAllHandler(req, res);
    });

    const catchAllPort = await new Promise<number>((resolve) => {
      catchAllServer.listen(0, '127.0.0.1', () => {
        const addr = catchAllServer.address();
        resolve(addr && typeof addr === 'object' ? addr.port : 0);
      });
    });

    try {
      const viteRes = await sendHttpRequest(catchAllPort, '/.vite/manifest.json');
      expect(viteRes.statusCode).toBe(404);
      expect(viteRes.body).not.toContain('Catch-All SSR');

      const envRes = await sendHttpRequest(catchAllPort, '/.env');
      expect(envRes.statusCode).toBe(404);
      expect(envRes.body).not.toContain('Catch-All SSR');
    } finally {
      await new Promise<void>((resolve) => {
        catchAllServer.close(() => resolve());
      });
    }
  });

  it('resolves backpressure drain wait and cleans up drain listener when client closes socket prematurely', async () => {
    const streamManifest: RouteManifest = {
      routes: [
        { id: 'stream', pattern: '/stream', component: NodeBackpressureStreamPage, loaders: [] },
      ],
      match: (p) =>
        p === '/stream'
          ? {
              id: 'stream',
              pattern: '/stream',
              params: {},
              component: NodeBackpressureStreamPage,
              loaders: [],
            }
          : null,
    };

    const handler = createNodeHandler({
      manifest: streamManifest,
      clientDistDir,
      secrets: ['node-backpressure-secret'],
    });

    const mockReq = Object.assign(new EventEmitter(), {
      url: '/stream',
      method: 'GET',
      headers: { host: '127.0.0.1' },
    });

    let writeCount = 0;
    let resolveFirstWrite!: () => void;
    const firstWriteCalled = new Promise<void>((resolve) => {
      resolveFirstWrite = resolve;
    });

    const mockRes = Object.assign(new EventEmitter(), {
      statusCode: 200,
      statusMessage: 'OK',
      writableEnded: false,
      setHeader: () => {},
      write: () => {
        writeCount += 1;
        if (writeCount === 1) {
          resolveFirstWrite();
        }
        return false;
      },
      end: () => {
        mockRes.writableEnded = true;
      },
    });

    const pending = handler(mockReq as never, mockRes as never);
    await firstWriteCalled;
    mockRes.emit('close');

    const outcome = await Promise.race([
      pending.then(() => 'resolved'),
      new Promise<string>((r) => setTimeout(() => r('timeout'), 300)),
    ]);

    expect(outcome).toBe('resolved');
    expect(mockRes.listenerCount('drain')).toBe(0);
  });

  it('serves GET /api/health and POST /api/echo API routes over real node:http server', async () => {
    const apiHandler = createNodeHandler({
      manifest: {
        routes: [],
        match: () => null,
        apiRoutes: [
          { id: 'api-health', pattern: '/api/health', handlers: nodeApiHealthHandlers },
          { id: 'api-echo', pattern: '/api/echo', handlers: nodeApiEchoHandlers },
        ],
        matchApi: (pathname: string): MatchedApiRoute | null => {
          if (pathname === '/api/health') {
            return {
              id: 'api-health',
              pattern: '/api/health',
              params: {},
              handlers: nodeApiHealthHandlers,
            };
          }
          if (pathname === '/api/echo') {
            return {
              id: 'api-echo',
              pattern: '/api/echo',
              params: {},
              handlers: nodeApiEchoHandlers,
            };
          }
          return null;
        },
      },
      secrets: ['node-api-secret'],
    });

    const apiServer = createServer((req, res) => {
      void apiHandler(req, res);
    });

    const apiPort = await new Promise<number>((resolve) => {
      apiServer.listen(0, '127.0.0.1', () => {
        const addr = apiServer.address();
        resolve(addr && typeof addr === 'object' ? addr.port : 0);
      });
    });

    try {
      const healthRes = await sendHttpRequest(apiPort, '/api/health');
      expect(healthRes.statusCode).toBe(200);
      expect(JSON.parse(healthRes.body)).toEqual({ status: 'healthy' });

      const echoRes = await sendHttpRequest(apiPort, '/api/echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hello: 'node' }),
      });
      expect(echoRes.statusCode).toBe(201);
      expect(JSON.parse(echoRes.body)).toEqual({ echoed: { hello: 'node' } });
    } finally {
      await new Promise<void>((resolve) => {
        apiServer.close(() => resolve());
      });
    }
  });

  it('negotiates Weak ETag 304 Not Modified on static assets', async () => {
    const first = await sendHttpRequest(port, '/assets/app-abc123.js');
    expect(first.statusCode).toBe(200);
    const etag = String(first.headers.etag ?? '');
    expect(etag.startsWith('W/"')).toBe(true);

    const second = await sendHttpRequest(port, '/assets/app-abc123.js', {
      headers: { 'if-none-match': etag },
    });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe('');
  });

  it('serves /sw.js with no-cache and /manifest.webmanifest with application/manifest+json', async () => {
    const swRes = await sendHttpRequest(port, '/sw.js');
    expect(swRes.statusCode).toBe(200);
    expect(swRes.headers['cache-control']).toBe('no-cache, must-revalidate');

    const manifestRes = await sendHttpRequest(port, '/manifest.webmanifest');
    expect(manifestRes.statusCode).toBe(200);
    expect(String(manifestRes.headers['content-type'])).toContain('application/manifest+json');
  });

  it('compresses >=1KB compressible static assets with gzip when Accept-Encoding includes gzip', async () => {
    const compressedRes = await sendHttpRequest(port, '/assets/bundle-2kb.js', {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(compressedRes.statusCode).toBe(200);
    expect(compressedRes.headers['content-encoding']).toBe('gzip');
    expect(compressedRes.headers.vary).toBe('Accept-Encoding');

    const uncompressedRes = await sendHttpRequest(port, '/assets/bundle-2kb.js');
    expect(uncompressedRes.statusCode).toBe(200);
    expect(uncompressedRes.headers['content-encoding']).toBeUndefined();
    expect(uncompressedRes.headers.vary).toBe('Accept-Encoding');
  });
});

const nodeBackpressureSlowLoader = serverLoader(
  async () => {
    await new Promise((r) => setTimeout(r, 20));
    return { chunk: 'delayed' };
  },
  { id: 'nodeBackpressureSlowLoader', scope: 'private' },
);

function NodeBackpressureStreamChild() {
  const data = nodeBackpressureSlowLoader.read({});
  return <span>{data.chunk}</span>;
}

function NodeBackpressureStreamPage() {
  return (
    <div>
      <Suspense fallback={<span>loading</span>}>
        <NodeBackpressureStreamChild />
      </Suspense>
    </div>
  );
}
