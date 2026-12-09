// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as viteEntry from '../../packages/reknew/src/compiler/index';
import { reknew } from '../../packages/reknew/src/compiler/vite-plugin';
import { configureImages, getImageConfig } from '../../packages/reknew/src/runtime/react/image';
import { getRequestContext, serverAction, serverLoader } from '../../packages/reknew/src/server';
import { allowExpectedError } from '../setup-integrity-gate';

const devApiItemsRouteMod = {
  GET: async (
    _req: Request,
    ctx: { params: Record<string, string>; searchParams: URLSearchParams },
  ) => Response.json({ id: ctx.params.id, mode: ctx.searchParams.get('mode') }),
  POST: async (req: Request, ctx: { params: Record<string, string> }) => {
    const body = await req.json();
    return Response.json({ created: true, id: ctx.params.id, body }, { status: 201 });
  },
};

function createMockMiddlewareResponse() {
  const headers = new Map<string, string>();
  const chunks: Buffer[] = [];
  let finished = false;
  const res = {
    statusCode: 200,
    statusMessage: 'OK',
    setHeader: (k: string, v: unknown) => {
      headers.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
    },
    write: (chunk: unknown) => {
      chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk)));
    },
    end: (chunk?: unknown) => {
      if (chunk) {
        chunks.push(chunk instanceof Uint8Array ? Buffer.from(chunk) : Buffer.from(String(chunk)));
      }
      finished = true;
    },
  };
  return {
    res,
    headers,
    isFinished: () => finished,
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('Vite Plugin integration (reknew)', () => {
  it('returns a Vite plugin object with pre enforcement and hooks', () => {
    const plugin = reknew();
    expect(plugin.name).toBe('reknew');
    expect(plugin.enforce).toBe('pre');
    expect(typeof plugin.resolveId).toBe('function');
    expect(typeof plugin.transform).toBe('function');
  });

  it('exports reknew as named and default export from compiler entry', () => {
    expect(viteEntry.reknew).toBeDefined();
    expect(viteEntry.default).toBe(viteEntry.reknew);
    expect(typeof viteEntry.transformServerCode).toBe('function');
    expect(typeof viteEntry.assertClientBoundary).toBe('function');
  });

  it('guards environment boundaries in client resolveId hook', () => {
    const plugin = reknew({
      security: {
        serverOnlyPackages: ['ioredis', '@prisma/client'],
      },
    });

    const resolve = plugin.resolveId as (
      source: string,
      importer: string | undefined,
      options?: { ssr?: boolean },
    ) => unknown;

    expect(() => resolve('node:fs', '/src/app/page.tsx', { ssr: false })).toThrowError(
      /Node\.js built-in module "node:fs" cannot be imported in client code/,
    );

    expect(() => resolve('./db.server', '/src/app/page.tsx', { ssr: false })).toThrowError(
      /Server-only module "\.\/db\.server" cannot be imported in client code/,
    );

    expect(() => resolve('@prisma/client', '/src/app/page.tsx', { ssr: false })).toThrowError(
      /Server-only package "@prisma\/client" cannot be imported in client code/,
    );

    expect(resolve('node:fs', '/src/app/page.tsx', { ssr: true })).toBeNull();
    expect(resolve('./db.server', '/src/app/page.tsx', { ssr: true })).toBeNull();
    expect(resolve('@prisma/client', '/src/app/page.tsx', { ssr: true })).toBeNull();
    expect(resolve('react', '/src/app/page.tsx', { ssr: false })).toBeNull();
  });

  it('transforms serverLoader and serverAction in client transform hook', async () => {
    const plugin = reknew();
    const transform = plugin.transform as (
      code: string,
      id: string,
      options?: { ssr?: boolean },
    ) => Promise<{ code: string; map?: unknown } | null> | { code: string; map?: unknown } | null;

    const sourceCode = `
import { serverLoader, serverAction, createTag } from 'reknew';
import { db } from './db.server';
import { marked } from 'marked';

export const articleTag = createTag('article');

export const articleLoader = serverLoader(
  async ({ id }: { id: string }) => {
    const post = await db.post.findUnique({ where: { id } });
    return { content: marked(post.content) };
  },
  { id: 'article_detail', scope: 'public' }
);

export const updateArticleAction = serverAction(
  async ({ id, title }: { id: string; title: string }) => {
    await db.post.update({ where: { id }, data: { title } });
    return { ok: true };
  },
  { id: 'update_article' }
);
`;

    const clientResult = await transform(sourceCode, '/src/entities/article/model.ts', {
      ssr: false,
    });

    expect(clientResult).not.toBeNull();
    expect(clientResult?.code).toContain('__createLoaderProxy("article_detail"');
    expect(clientResult?.code).toContain('__createActionProxy("update_article")');
    expect(clientResult?.code).toContain('createTag');
    expect(clientResult?.code).not.toContain('serverLoader(');
    expect(clientResult?.code).not.toContain('serverAction(');
    expect(clientResult?.code).not.toContain('db.post');
    expect(clientResult?.code).not.toContain('./db.server');
    expect(clientResult?.code).not.toContain('marked');

    const ssrResult = await transform(sourceCode, '/src/entities/article/model.ts', { ssr: true });
    expect(ssrResult).toBeNull();
  });

  it('skips transformation for node_modules or files without server functions', async () => {
    const plugin = reknew();
    const transform = plugin.transform as (
      code: string,
      id: string,
      options?: { ssr?: boolean },
    ) => Promise<{ code: string; map?: unknown } | null> | { code: string; map?: unknown } | null;

    const plainCode = `
export function Button() {
  return <button>Click</button>;
}
`;

    const plainResult = await transform(plainCode, '/src/components/Button.tsx', { ssr: false });
    expect(plainResult).toBeNull();

    const nodeModulesResult = await transform(
      'export const x = serverLoader(() => {});',
      '/node_modules/some-lib/index.js',
      { ssr: false },
    );
    expect(nodeModulesResult).toBeNull();
  });

  it('attaches SSR and RPC middleware in configureServer hook', async () => {
    const plugin = reknew();
    // biome-ignore lint/suspicious/noExplicitAny: mock middlewares array
    const mockMiddlewares: Array<(req: any, res: any, next: (err?: any) => void) => void> = [];
    const mockServer = {
      middlewares: {
        // biome-ignore lint/suspicious/noExplicitAny: mock use
        use: (fn: any) => mockMiddlewares.push(fn),
      },
      watcher: {
        on: () => {},
      },
    };

    // biome-ignore lint/suspicious/noExplicitAny: mock ViteDevServer
    (plugin.configureServer as any)?.(mockServer);

    expect(mockMiddlewares.length).toBeGreaterThan(0);

    // biome-ignore lint/suspicious/noExplicitAny: resolveId hook
    const resolveId = plugin.resolveId as any;
    expect(resolveId('virtual:reknew/client-entry')).toBe('\0virtual:reknew/client-entry');
    expect(resolveId('virtual:reknew/routes')).toBe('\0virtual:reknew/routes');

    // biome-ignore lint/suspicious/noExplicitAny: load hook
    const load = plugin.load as any;
    const clientEntryCode = load('\0virtual:reknew/client-entry');
    expect(clientEntryCode).toContain('hydrateClient');
    expect(clientEntryCode).toContain('RouterRoot');

    const routesCode = load('\0virtual:reknew/routes');
    expect(routesCode).toContain('export default');
    expect(routesCode).toContain('match(');

    const middleware = mockMiddlewares[0];
    expect(middleware).toBeDefined();

    const headersWritten: Record<string, string> = {};
    let writtenBody = '';
    const mockRes = {
      statusCode: 200,
      statusMessage: 'OK',
      setHeader: (k: string, v: string) => {
        headersWritten[k.toLowerCase()] = v;
      },
      // biome-ignore lint/suspicious/noExplicitAny: mock chunk
      write: (chunk: any) => {
        writtenBody += chunk.toString();
      },
      // biome-ignore lint/suspicious/noExplicitAny: mock chunk
      end: (finalChunk?: any) => {
        if (finalChunk) writtenBody += finalChunk.toString();
      },
    };

    let nextCalled = false;
    await middleware?.(
      {
        url: '/_reknew/loader/unknown_loader?k=v',
        method: 'GET',
        headers: { host: 'localhost:5173' },
      },
      mockRes,
      () => {
        nextCalled = true;
      },
    );

    expect(mockRes.statusCode).toBe(404);
    expect(nextCalled).toBe(false);
    expect(writtenBody).toBeDefined();
  });

  it('configures build.rollupOptions.input and manifest when index.html is absent', () => {
    const plugin = reknew();
    const configHook = plugin.config as (userConfig: {
      root?: string;
      build?: { manifest?: boolean; rollupOptions?: { input?: unknown } };
    }) => { build?: { manifest?: boolean; rollupOptions?: { input?: unknown } } } | undefined;

    expect(typeof configHook).toBe('function');

    const result = configHook({
      root: '/non/existent/path/without/index/html',
    });

    expect(result).toBeDefined();
    expect(result?.build?.rollupOptions?.input).toBe('virtual:reknew/client-entry');
    expect(result?.build?.manifest).toBe(true);

    const userDefinedInputResult = configHook({
      root: '/non/existent/path/without/index/html',
      build: {
        rollupOptions: {
          input: 'src/custom-entry.ts',
        },
      },
    });

    expect(userDefinedInputResult).toBeUndefined();
  });

  it('auto-loads reknew.config from projectRoot and merges security.serverOnlyPackages with plugin options', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-config-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(
      join(tempDir, 'reknew.config.mjs'),
      `export default {
  mode: 'stateful',
  security: {
    secrets: ['config-file-secret'],
    serverOnlyPackages: ['config-secret-sdk'],
  },
};`,
    );

    try {
      const plugin = reknew({
        security: {
          serverOnlyPackages: ['plugin-secret-sdk'],
        },
      });
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const resolve = plugin.resolveId as (
        source: string,
        importer: string | undefined,
        options?: { ssr?: boolean },
      ) => unknown;

      expect(() => resolve('config-secret-sdk', '/src/app/page.tsx', { ssr: false })).toThrowError(
        /Server-only package "config-secret-sdk" cannot be imported in client code/,
      );
      expect(() => resolve('plugin-secret-sdk', '/src/app/page.tsx', { ssr: false })).toThrowError(
        /Server-only package "plugin-secret-sdk" cannot be imported in client code/,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('loads TypeScript reknew.config.ts and wires mode, cache, and security flags into dev middleware', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-tsconfig-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(tempDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const typesPath = resolve(process.cwd(), 'packages/reknew/src/types.ts').replace(/\\/g, '/');
    writeFileSync(
      join(tempDir, 'reknew.config.ts'),
      `import type { ReknewConfig } from '${typesPath}';

const config = {
  mode: 'serverless',
  cache: {
    maxMemoryBytes: 4096,
  },
  security: {
    secrets: ['ts-config-secret'],
    serverOnlyPackages: ['ts-server-sdk'],
    preventPublicLoaderCrossSite: true,
    requireReknewRequest: true,
  },
  debug: false,
} satisfies ReknewConfig;

export default config;
`,
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const resolveId = plugin.resolveId as (
        source: string,
        importer: string | undefined,
        options?: { ssr?: boolean },
      ) => unknown;
      expect(() => resolveId('ts-server-sdk', '/src/app/page.tsx', { ssr: false })).toThrowError(
        /Server-only package "ts-server-sdk" cannot be imported in client code/,
      );

      let execCount = 0;
      const serverlessPubLoader = serverLoader(
        async () => {
          execCount += 1;
          return { count: execCount };
        },
        {
          id: 'serverlessPubLoader',
          scope: 'public',
          serverStaleTime: 60_000,
        },
      );

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: {
            statusCode: number;
            statusMessage: string;
            setHeader: (k: string, v: string) => void;
            write: (chunk: unknown) => void;
            end: (chunk?: unknown) => void;
          },
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: {
          use: (fn: (typeof middlewares)[number]) => middlewares.push(fn),
        },
        watcher: { on: () => {} },
        ssrLoadModule: async () => ({
          handleRpcRequest: (await import('../../packages/reknew/src/server')).handleRpcRequest,
          getAllServerLoaders: () => new Map([[serverlessPubLoader.id, serverlessPubLoader]]),
          getAllServerActions: () => new Map(),
          handleSsr: (await import('../../packages/reknew/src/server')).handleSsr,
        }),
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];
      expect(middleware).toBeDefined();

      const invokeRpc = async (headers: Record<string, string>) => {
        let body = '';
        const mockRes = {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: () => {},
          write: (c: unknown) => {
            body += String(c);
          },
          end: (c?: unknown) => {
            if (c) body += String(c);
          },
        };
        await middleware?.(
          {
            url: '/_reknew/loader/serverlessPubLoader?args={}',
            method: 'GET',
            headers: { host: 'localhost:5173', ...headers },
          },
          mockRes,
          () => {},
        );
        return { statusCode: mockRes.statusCode, body };
      };

      const crossSiteRes = await invokeRpc({
        'sec-fetch-site': 'cross-site',
        'x-reknew-request': '1',
      });
      expect(crossSiteRes.statusCode).toBe(403);

      const missingHeaderRes = await invokeRpc({});
      expect(missingHeaderRes.statusCode).toBe(403);

      const firstOk = await invokeRpc({ 'x-reknew-request': '1' });
      const secondOk = await invokeRpc({ 'x-reknew-request': '1' });
      expect(firstOk.statusCode).toBe(200);
      expect(secondOk.statusCode).toBe(200);
      expect(execCount).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('logs console.warn when reknew.config file fails to load instead of silently swallowing errors', async () => {
    allowExpectedError(/failed to load config from/);
    const tempDir = join(
      tmpdir(),
      `reknew-badconfig-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(tempDir, { recursive: true });
    writeFileSync(join(tempDir, 'reknew.config.mjs'), 'export default {{{ invalid syntax;');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('caches dev RPC route module loading across requests until watcher change and passes cookies to dev SSR', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-dev-cache-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const appDir = join(tempDir, 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, 'page.tsx'),
      `export default function HomePage() { return <div>Home</div>; }`,
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const watcherListeners = new Map<string, (file: string) => void>();
      const pagePath = resolve(tempDir, 'app/page.tsx');
      let pageLoadCount = 0;
      let capturedCookies: Record<string, string> | undefined;

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: {
            statusCode: number;
            statusMessage: string;
            setHeader: (k: string, v: string) => void;
            write: (chunk: unknown) => void;
            end: (chunk?: unknown) => void;
          },
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: {
          use: (fn: (typeof middlewares)[number]) => middlewares.push(fn),
        },
        watcher: {
          on: (event: string, cb: (file: string) => void) => {
            watcherListeners.set(event, cb);
          },
        },
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              handleRpcRequest: (await import('../../packages/reknew/src/server')).handleRpcRequest,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
              handleSsr: async (
                _req: Request,
                opts: { getCookies?: (r: Request) => Record<string, string> },
              ) => {
                capturedCookies = opts.getCookies?.(_req);
                return new Response('<html></html>', { status: 200 });
              },
            };
          }
          if (id === pagePath) {
            pageLoadCount += 1;
            return { default: () => null };
          }
          return {};
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];
      expect(middleware).toBeDefined();

      const invokeReq = async (url: string, headers: Record<string, string> = {}) => {
        const mockRes = {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: () => {},
          write: () => {},
          end: () => {},
        };
        await middleware?.(
          { url, method: 'GET', headers: { host: 'localhost:5173', ...headers } },
          mockRes,
          () => {},
        );
      };

      await invokeReq('/_reknew/loader/missing?args={}');
      await invokeReq('/_reknew/loader/missing?args={}');
      expect(pageLoadCount).toBe(1);

      watcherListeners.get('change')?.(pagePath);
      await invokeReq('/_reknew/loader/missing?args={}');
      expect(pageLoadCount).toBe(2);

      await invokeReq('/', {
        accept: 'text/html',
        cookie: 'session=abc123; theme=dark%20mode',
      });
      expect(capturedCookies).toEqual({
        session: 'abc123',
        theme: 'dark mode',
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes parsed cookies and headers into dev RPC contextInit and preserves first-wins duplicate cookies', async () => {
    const { getRequestContext } = await import('../../packages/reknew/src/server/request-context');
    let observedCookies: Record<string, string> | undefined;
    let observedAuthHeader: string | null = null;

    const privLoader = serverLoader(
      async () => {
        const ctx = getRequestContext();
        observedCookies = ctx?.getCookies();
        observedAuthHeader = ctx?.getHeaders().get('authorization') ?? null;
        return { ok: true };
      },
      { id: 'devRpcPrivLoader', scope: 'private' },
    );

    const plugin = reknew();
    await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
      root: process.cwd(),
      mode: 'development',
    });

    const middlewares: Array<
      (
        req: {
          url?: string;
          method?: string;
          headers: Record<string, string>;
          [Symbol.asyncIterator]?: () => AsyncIterator<Buffer>;
        },
        res: {
          statusCode: number;
          statusMessage: string;
          setHeader: (k: string, v: unknown) => void;
          write: (chunk: unknown) => void;
          end: (chunk?: unknown) => void;
        },
        next: (err?: unknown) => void,
      ) => Promise<void> | void
    > = [];

    const mockServer = {
      middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
      watcher: { on: () => {} },
      ssrLoadModule: async () => ({
        handleRpcRequest: (await import('../../packages/reknew/src/server')).handleRpcRequest,
        getAllServerLoaders: () => new Map([[privLoader.id, privLoader]]),
        getAllServerActions: () => new Map(),
        handleSsr: (await import('../../packages/reknew/src/server')).handleSsr,
      }),
    };

    await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
    const middleware = middlewares[0];
    const bodyText = JSON.stringify({ loaders: [{ loaderId: privLoader.id, args: {} }] });

    const mockRes = {
      statusCode: 200,
      statusMessage: 'OK',
      setHeader: () => {},
      write: () => {},
      end: () => {},
    };

    await middleware?.(
      {
        url: '/_reknew/private-batch',
        method: 'POST',
        headers: {
          host: 'localhost:5173',
          'x-reknew-request': '1',
          origin: 'http://localhost:5173',
          'content-type': 'application/json',
          cookie: 'session=first; session=second; theme=dark',
          authorization: 'Bearer dev-jwt-token',
        },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(bodyText);
        },
      },
      mockRes,
      () => {},
    );

    expect(mockRes.statusCode).toBe(200);
    expect(observedCookies).toEqual({ session: 'first', theme: 'dark' });
    expect(observedAuthHeader).toBe('Bearer dev-jwt-token');
  });

  it('clears devMemoryCache on watcher change and skips ssrLoadModule on static asset requests', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-hmr-cache-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function Page() { return null; }',
    );

    try {
      let execCount = 0;
      const pubLoader = serverLoader(
        async () => {
          execCount += 1;
          return { count: execCount };
        },
        { id: 'hmrPubLoader', scope: 'public', serverStaleTime: 60_000 },
      );

      const plugin = reknew({ mode: 'stateful' });
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const watcherListeners = new Map<string, (file: string) => void>();
      const ssrLoadCalls: string[] = [];
      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: {
            statusCode: number;
            statusMessage: string;
            setHeader: (k: string, v: unknown) => void;
            write: (chunk: unknown) => void;
            end: (chunk?: unknown) => void;
          },
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: {
          on: (event: string, cb: (file: string) => void) => {
            watcherListeners.set(event, cb);
          },
        },
        ssrLoadModule: async (id: string) => {
          ssrLoadCalls.push(id);
          return {
            handleRpcRequest: (await import('../../packages/reknew/src/server')).handleRpcRequest,
            getAllServerLoaders: () => new Map([[pubLoader.id, pubLoader]]),
            getAllServerActions: () => new Map(),
            handleSsr: (await import('../../packages/reknew/src/server')).handleSsr,
          };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      let nextCalled = false;
      await middleware?.(
        {
          url: '/assets/app.js',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: '*/*' },
        },
        {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: () => {},
          write: () => {},
          end: () => {},
        },
        () => {
          nextCalled = true;
        },
      );
      expect(nextCalled).toBe(true);
      expect(ssrLoadCalls).toHaveLength(0);

      const callRpc = async () => {
        const res = {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: () => {},
          write: () => {},
          end: () => {},
        };
        await middleware?.(
          {
            url: '/_reknew/loader/hmrPubLoader?args={}',
            method: 'GET',
            headers: { host: 'localhost:5173' },
          },
          res,
          () => {},
        );
      };

      await callRpc();
      await callRpc();
      expect(execCount).toBe(1);

      watcherListeners.get('change')?.(join(tempDir, 'app', 'page.tsx'));
      await callRpc();
      expect(execCount).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('forwards secrets for rev verification, storeAdapter/enableLocalCache, and debug: false from options', async () => {
    const { createRevisionToken } = await import('../../packages/reknew/src/server/revision-token');
    const store = new Map<string, import('../../packages/reknew/src/types').ServerCacheEntry>();
    const adapterSet = vi.fn(
      async (k: string, e: import('../../packages/reknew/src/types').ServerCacheEntry) => {
        store.set(k, e);
      },
    );

    const revLoader = serverLoader(async () => ({ ok: true }), {
      id: 'configWiredPubLoader',
      scope: 'public',
      serverStaleTime: 60_000,
      cacheTag: () => ['wired:tag' as import('../../packages/reknew/src/types').CacheTag],
    });

    const plugin = reknew({
      mode: 'stateful',
      cache: {
        maxMemoryBytes: 8192,
        enableLocalCache: false,
        storeAdapter: {
          get: async (k) => store.get(k) ?? null,
          set: adapterSet,
          delete: async (k) => {
            store.delete(k);
          },
          invalidateTags: async () => {},
        },
      },
      security: {
        secrets: ['wired-secret-key'],
      },
      debug: false,
    });

    await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
      root: process.cwd(),
      mode: 'development',
    });

    const middlewares: Array<
      (
        req: { url?: string; method?: string; headers: Record<string, string> },
        res: {
          statusCode: number;
          statusMessage: string;
          setHeader: (k: string, v: unknown) => void;
          write: (chunk: unknown) => void;
          end: (chunk?: unknown) => void;
        },
        next: (err?: unknown) => void,
      ) => Promise<void> | void
    > = [];

    const mockServer = {
      middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
      watcher: { on: () => {} },
      ssrLoadModule: async () => ({
        handleRpcRequest: (await import('../../packages/reknew/src/server')).handleRpcRequest,
        getAllServerLoaders: () => new Map([[revLoader.id, revLoader]]),
        getAllServerActions: () => new Map(),
        handleSsr: (await import('../../packages/reknew/src/server')).handleSsr,
      }),
    };

    await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
    const middleware = middlewares[0];

    const revToken = await createRevisionToken({
      invalidatedTags: ['wired:tag'],
      secret: 'wired-secret-key',
    });

    const responseHeaders = new Map<string, string>();
    await middleware?.(
      {
        url: `/_reknew/loader/configWiredPubLoader?args={}&rev=${encodeURIComponent(revToken)}`,
        method: 'GET',
        headers: { host: 'localhost:5173' },
      },
      {
        statusCode: 200,
        statusMessage: 'OK',
        setHeader: (k, v) => responseHeaders.set(k.toLowerCase(), String(v)),
        write: () => {},
        end: () => {},
      },
      () => {},
    );

    expect(responseHeaders.get('x-reknew-rev')).toBe('bypass');

    await middleware?.(
      {
        url: '/_reknew/loader/configWiredPubLoader?args={}',
        method: 'GET',
        headers: { host: 'localhost:5173' },
      },
      {
        statusCode: 200,
        statusMessage: 'OK',
        setHeader: () => {},
        write: () => {},
        end: () => {},
      },
      () => {},
    );
    expect(adapterSet).toHaveBeenCalledTimes(1);
  });

  it('skips client-entry config injection when isSsrBuild is true', async () => {
    const tempDir = join(tmpdir(), `reknew-ssr-build-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    try {
      const plugin = reknew();
      const configHook = plugin.config as (
        userConfig: { root?: string; build?: { ssr?: boolean } },
        env: { command: string; mode: string; isSsrBuild?: boolean },
      ) => unknown;

      expect(
        configHook({ root: tempDir }, { command: 'build', mode: 'production', isSsrBuild: true }),
      ).toBeUndefined();
      expect(
        configHook(
          { root: tempDir, build: { ssr: true } },
          { command: 'build', mode: 'production' },
        ),
      ).toBeUndefined();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('emits default private scope, revalidateOnFocus: true, and .catch reset in virtual:reknew/routes', async () => {
    const tempDir = join(tmpdir(), `reknew-virtual-routes-${Date.now()}`);
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app/page.tsx'),
      `import { serverLoader, useCache } from 'reknew';
export const myLoader = serverLoader(async () => ({ ok: true }));
export default function Page() {
  useCache(myLoader);
  return null;
}
`,
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });
      const loadHook = plugin.load as (id: string) => string | null;
      const code = loadHook('\0virtual:reknew/routes');
      expect(code).toContain('"scope":"private"');
      expect(code).toContain('"revalidateOnFocus":true');
      expect(code).toContain('inFlightPromise = null');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('renders root app/not-found.tsx with 404 for unmatched HTML routes and preserves nonce on dev scripts', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-404-csp-${Date.now()}`);
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app/layout.tsx'),
      'export default function RootLayout({ children }: { children: unknown }) { return children; }',
    );
    writeFileSync(
      join(tempDir, 'app/page.tsx'),
      'export default function Home() { return "home"; }',
    );
    writeFileSync(
      join(tempDir, 'app/not-found.tsx'),
      'export default function NotFound() { return "custom-404"; }',
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: {
            statusCode: number;
            statusMessage: string;
            setHeader: (k: string, v: unknown) => void;
            write: (chunk: unknown) => void;
            end: (chunk?: unknown) => void;
          },
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        transformIndexHtml: async (_url: string, html: string) =>
          html.replace('<head>', '<head><script type="module" src="/@vite/client"></script>'),
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              handleRpcRequest: (await import('../../packages/reknew/src/server')).handleRpcRequest,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
              handleSsr: async () =>
                new Response('<!doctype html><html><head></head><body>OK</body></html>', {
                  status: 200,
                  headers: {
                    'content-type': 'text/html; charset=utf-8',
                    'content-security-policy': "script-src 'self' 'nonce-devnonce123'",
                  },
                }),
            };
          }
          if (id.endsWith('not-found.tsx')) {
            return { default: () => 'custom-404' };
          }
          if (id.endsWith('layout.tsx')) {
            return { default: ({ children }: { children: unknown }) => children };
          }
          return { default: () => 'home' };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      let nextCalled = false;
      await middleware?.(
        { url: '/logo.png?v=1', method: 'GET', headers: { accept: '*/*' } },
        {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: () => {},
          write: () => {},
          end: () => {},
        },
        () => {
          nextCalled = true;
        },
      );
      expect(nextCalled).toBe(true);

      let status404 = 0;
      await middleware?.(
        { url: '/does-not-exist', method: 'GET', headers: { accept: 'text/html' } },
        {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: () => {},
          write: () => {},
          end: () => {},
        },
        () => {},
      );
      const resObj404 = {
        statusCode: 200,
        statusMessage: 'OK',
        setHeader: () => {},
        write: () => {},
        end: () => {
          status404 = resObj404.statusCode;
        },
      };
      await middleware?.(
        { url: '/does-not-exist', method: 'GET', headers: { accept: 'text/html' } },
        resObj404,
        () => {},
      );
      expect(status404).toBe(404);

      const chunks: string[] = [];
      const resObj200 = {
        statusCode: 200,
        statusMessage: 'OK',
        setHeader: () => {},
        write: (c: unknown) => chunks.push(String(c)),
        end: (c?: unknown) => {
          if (c) chunks.push(String(c));
        },
      };
      await middleware?.(
        { url: '/', method: 'GET', headers: { accept: 'text/html' } },
        resObj200,
        () => {},
      );
      const htmlOut = chunks.join('');
      expect(htmlOut).toContain('nonce="devnonce123"');
      expect(htmlOut).toContain('/@vite/client');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves query string in virtual:reknew/client-entry initialPath', () => {
    const tempDir = join(
      tmpdir(),
      `reknew-client-entry-query-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function Home() { return null; }',
    );

    try {
      const plugin = reknew();
      (plugin.configResolved as (config: { root: string; mode?: string }) => void)({
        root: tempDir,
        mode: 'development',
      });
      const code = (plugin.load as (id: string) => string)('\0virtual:reknew/client-entry');
      expect(code).toContain('window.location.pathname + window.location.search');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('appends connect-src ws/wss to default CSP without connect-src, handles UTF-8 chunk split, deletes content-length, disables 404 cache, and normalizes //evil.com', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-dev-hardening-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const appDir = join(tempDir, 'app');
    mkdirSync(join(appDir, 'evil.com', 'path'), { recursive: true });
    writeFileSync(join(appDir, 'page.tsx'), 'export default function Home() { return null; }');
    writeFileSync(
      join(appDir, 'evil.com', 'path', 'page.tsx'),
      'export default function EvilPath() { return null; }',
    );
    writeFileSync(
      join(appDir, 'not-found.tsx'),
      'export default function NotFound() { return null; }',
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: {
            statusCode: number;
            statusMessage: string;
            setHeader: (k: string, v: string) => void;
            write: (chunk: unknown) => void;
            end: (chunk?: unknown) => void;
          },
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      let captured404ShellCache: string | undefined;
      let capturedShellCache: string | undefined;
      let capturedRequestUrl = '';
      const koreanBytes = Buffer.from(
        '<!DOCTYPE html><html><head><title>한글테스트</title></head><body>안녕</body></html>',
        'utf8',
      );
      const splitIdx = koreanBytes.indexOf(Buffer.from('한글', 'utf8')) + 1;

      const mockServer = {
        middlewares: {
          use: (fn: (typeof middlewares)[number]) => middlewares.push(fn),
        },
        watcher: { on: () => {} },
        transformIndexHtml: async (_url: string, html: string) =>
          html.replace('<head>', '<head><script type="module" src="/@vite/client"></script>'),
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              handleRpcRequest: async () => null,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
              handleSsr: async (req: Request, opts: { shellCache?: string }) => {
                capturedRequestUrl = req.url;
                capturedShellCache = opts.shellCache;
                if (new URL(req.url).pathname === '/does-not-exist') {
                  captured404ShellCache = opts.shellCache;
                  return new Response('<html>404</html>', {
                    status: 200,
                    headers: {
                      'content-type': 'text/html',
                      'cache-control': 'public, s-maxage=300',
                      etag: '"404-etag"',
                    },
                  });
                }
                const stream = new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(koreanBytes.subarray(0, splitIdx));
                    controller.enqueue(koreanBytes.subarray(splitIdx));
                    controller.close();
                  },
                });
                return new Response(stream, {
                  status: 200,
                  headers: {
                    'content-type': 'text/html; charset=utf-8',
                    'content-length': '1234',
                    'content-security-policy': "default-src 'self'",
                  },
                });
              },
            };
          }
          return { default: () => null };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const headers200 = new Map<string, string>();
      const chunks200: Buffer[] = [];
      await middleware?.(
        {
          url: '//evil.com/path?a=1',
          method: 'GET',
          headers: { accept: 'text/html', host: 'localhost:5173' },
        },
        {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: (k, v) => headers200.set(k.toLowerCase(), v),
          write: (c) => chunks200.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))),
          end: (c) => {
            if (c) chunks200.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
          },
        },
        () => {},
      );

      expect(capturedRequestUrl).toBe('http://localhost:5173/evil.com/path?a=1');
      expect(headers200.has('content-length')).toBe(false);
      expect(headers200.get('content-security-policy')).toContain("connect-src 'self' ws: wss:");
      const outHtml = Buffer.concat(chunks200).toString('utf8');
      expect(outHtml).toContain('한글테스트');
      expect(outHtml).toContain('/@vite/client');
      expect(outHtml.indexOf('<!DOCTYPE html>')).toBe(0);

      const headers404 = new Map<string, string>();
      await middleware?.(
        {
          url: '/does-not-exist',
          method: 'GET',
          headers: { accept: 'text/html', host: 'localhost:5173' },
        },
        {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: (k, v) => headers404.set(k.toLowerCase(), v),
          write: () => {},
          end: () => {},
        },
        () => {},
      );
      expect(captured404ShellCache).toBe('off');
      expect(headers404.get('cache-control')).toBe('no-cache, no-store');
      expect(headers404.has('etag')).toBe(false);

      const pluginStaticOnly = reknew({ ssr: { shellCache: 'static-only' } });
      await (
        pluginStaticOnly.configResolved as (cfg: {
          root: string;
          command?: string;
          mode?: string;
        }) => Promise<void>
      )({
        root: tempDir,
        command: 'serve',
        mode: 'development',
      });
      const middlewaresStaticOnly: typeof middlewares = [];
      (pluginStaticOnly.configureServer as (s: unknown) => void)({
        ...mockServer,
        middlewares: {
          use: (fn: (typeof middlewares)[number]) => middlewaresStaticOnly.push(fn),
        },
      });
      capturedShellCache = undefined;
      await middlewaresStaticOnly[0]?.(
        {
          url: '/',
          method: 'GET',
          headers: { accept: 'text/html', host: 'localhost:5173' },
        },
        {
          statusCode: 200,
          statusMessage: 'OK',
          setHeader: () => {},
          write: () => {},
          end: () => {},
        },
        () => {},
      );
      expect(capturedShellCache).toBe('static-only');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('skips transform for non-JS/TS files such as CSS modules', () => {
    const plugin = reknew();
    const transformFn = plugin.transform as (
      code: string,
      id: string,
      opts?: { ssr?: boolean },
    ) => unknown;
    expect(
      transformFn('.cls { content: "serverLoader"; }', '/src/styles.css', { ssr: false }),
    ).toBeNull();
    expect(
      transformFn('.cls { content: "serverAction"; }', '/src/styles.css?inline', { ssr: true }),
    ).toBeNull();
  });

  it('precompiles route RegExps in virtual:reknew/routes and serves dot-containing dynamic dev routes via SSR', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-dot-route-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(join(tempDir, 'app', 'users', '[username]'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'users', '[username]', 'page.tsx'),
      'export default function UserPage() { return null; }\n',
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (c: { root: string }) => Promise<void>)?.({ root: tempDir });

      const loadFn = plugin.load as (id: string) => Promise<string | null> | string | null;
      const virtualRoutes = await loadFn('\0virtual:reknew/routes');
      expect(typeof virtualRoutes).toBe('string');
      expect(virtualRoutes).toContain('regex: new RegExp(');
      const matchFnBody = virtualRoutes?.split('function match(pathname)')[1] ?? '';
      expect(matchFnBody).not.toContain('new RegExp');

      const middlewares: Array<
        (req: unknown, res: unknown, next: () => void) => Promise<void> | void
      > = [];
      let nextCalled = false;
      const mockServer = {
        watcher: { on: () => {} },
        middlewares: {
          use: (fn: (req: unknown, res: unknown, next: () => void) => Promise<void> | void) => {
            middlewares.push(fn);
          },
        },
        ws: { send: () => {} },
        moduleGraph: { getModuleById: () => undefined, invalidateModule: () => {} },
        transformIndexHtml: async (_url: string, html: string) => html,
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              handleRpcRequest: async () => new Response('Not Found', { status: 404 }),
              getAllServerLoaders: () => ({}),
              getAllServerActions: () => ({}),
              handleSsr: async () =>
                new Response('<html><body>User OK</body></html>', {
                  status: 200,
                  headers: { 'content-type': 'text/html; charset=utf-8' },
                }),
            };
          }
          return { default: () => null };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];
      const chunks: Buffer[] = [];
      let statusCode = 0;
      await middleware?.(
        {
          url: '/users/john.doe',
          method: 'GET',
          headers: { accept: 'text/html', host: 'localhost:5173' },
        },
        {
          statusCode: 0,
          statusMessage: '',
          setHeader: () => {},
          write: (c: unknown) =>
            chunks.push(c instanceof Uint8Array ? Buffer.from(c) : Buffer.from(String(c))),
          end: (c?: unknown) => {
            statusCode = 200;
            if (c) {
              chunks.push(c instanceof Uint8Array ? Buffer.from(c) : Buffer.from(String(c)));
            }
          },
        },
        () => {
          nextCalled = true;
        },
      );

      expect(nextCalled).toBe(false);
      expect(statusCode).toBe(200);
      expect(Buffer.concat(chunks).toString('utf8')).toContain('User OK');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('derives identical HMAC userScope between dev SSR and dev private-batch RPC when dev.getSessionUser and security.secrets are configured', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-userscope-${Date.now()}`);
    try {
      mkdirSync(join(tempDir, 'app'), { recursive: true });
      writeFileSync(
        join(tempDir, 'app', 'page.tsx'),
        "import { serverLoader } from 'reknew'; export const pageLoader = serverLoader(async () => ({ ok: true }), { id: 'devHmacPrivLoader', scope: 'private' }); export default function HomePage() { const d = pageLoader.read({}); return d; }",
        'utf8',
      );

      const serverMod = await import('../../packages/reknew/src/server/index');
      const React = await import('react');
      const devPrivLoader = serverMod.serverLoader(async () => ({ ok: true }), {
        id: 'devHmacPrivLoader',
        scope: 'private',
      });

      const plugin = reknew({
        dev: {
          getSessionUser: () => ({ id: 'u42' }),
        },
        security: {
          secrets: ['shared-secret'],
        },
      });
      await (plugin.configResolved as (c: unknown) => Promise<void>)?.({
        root: tempDir,
        command: 'serve',
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: {
            url?: string;
            method?: string;
            headers: Record<string, string>;
            [Symbol.asyncIterator]?: () => AsyncIterator<Buffer>;
          },
          res: {
            statusCode: number;
            statusMessage: string;
            setHeader: (k: string, v: unknown) => void;
            write: (chunk: unknown) => void;
            end: (chunk?: unknown) => void;
          },
          next: () => void,
        ) => Promise<void>
      > = [];

      const mockServer = {
        middlewares: {
          use: (fn: (typeof middlewares)[number]) => middlewares.push(fn),
        },
        watcher: { on: () => {} },
        moduleGraph: { getModuleById: () => null },
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              ...serverMod,
              getAllServerLoaders: () => new Map([['devHmacPrivLoader', devPrivLoader]]),
              getAllServerActions: () => new Map(),
            };
          }
          return {
            default: () => React.createElement('div', null, 'Dev Home'),
            pageLoader: devPrivLoader,
          };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const ssrChunks: Buffer[] = [];
      let ssrStatus = 0;
      await middleware?.(
        {
          url: '/',
          method: 'GET',
          headers: { accept: 'text/html', host: 'localhost:5173' },
        },
        {
          statusCode: 0,
          statusMessage: '',
          setHeader: () => {},
          write: (c: unknown) =>
            ssrChunks.push(c instanceof Uint8Array ? Buffer.from(c) : Buffer.from(String(c))),
          end: (c?: unknown) => {
            if (ssrStatus === 0) ssrStatus = 200;
            if (c) {
              ssrChunks.push(c instanceof Uint8Array ? Buffer.from(c) : Buffer.from(String(c)));
            }
          },
        },
        () => {},
      );
      const ssrHtml = Buffer.concat(ssrChunks).toString('utf8');
      const ssrCacheMatch = ssrHtml.match(
        /<script[^>]*id="__REKNEW_CACHE__"[^>]*>([\s\S]*?)<\/script>/,
      );
      expect(ssrCacheMatch?.[1]).toBeTruthy();
      const ssrPayload = JSON.parse(ssrCacheMatch?.[1] ?? '{}') as { userScope?: string };
      expect(ssrPayload.userScope).toMatch(/^hmac_/);

      const rpcChunks: Buffer[] = [];
      const rpcRes = {
        statusCode: 0,
        statusMessage: '',
        setHeader: () => {},
        write: (c: unknown) =>
          rpcChunks.push(c instanceof Uint8Array ? Buffer.from(c) : Buffer.from(String(c))),
        end: (c?: unknown) => {
          if (c) {
            rpcChunks.push(c instanceof Uint8Array ? Buffer.from(c) : Buffer.from(String(c)));
          }
        },
      };
      const reqBody = Buffer.from(
        JSON.stringify({
          loaders: [{ loaderId: 'devHmacPrivLoader', args: {} }],
        }),
        'utf8',
      );
      await middleware?.(
        {
          url: '/_reknew/private-batch',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-reknew-request': '1',
            host: 'localhost:5173',
            origin: 'http://localhost:5173',
          },
          async *[Symbol.asyncIterator]() {
            yield reqBody;
          },
        },
        rpcRes,
        () => {},
      );
      expect(rpcRes.statusCode).toBe(200);
      const rpcPayload = JSON.parse(Buffer.concat(rpcChunks).toString('utf8')) as {
        userScope?: string;
      };
      expect(rpcPayload.userScope).toBe(ssrPayload.userScope);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('warns and skips asymmetric server-only images.loader in configResolved', async () => {
    const tempDir = join(
      tmpdir(),
      `reknew-img-loader-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(join(tempDir, 'app', 'page.tsx'), 'export default function HomePage() {}');

    const prevLoader = getImageConfig().loader;
    configureImages({ loader: undefined });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const plugin = reknew({
        images: {
          loader: ({ src }) => src,
        },
      });
      const configResolved = plugin.configResolved as (config: { root: string }) => Promise<void>;
      await configResolved({ root: tempDir });

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('[reknew] Custom images.loader'),
      );
      expect(getImageConfig().loader).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
      configureImages({ loader: prevLoader });
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('routes dev 404 through native manifest.notFound (match => null) and injects dev WS CSP and HMR client script', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-404-native-${Date.now()}`);
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app/layout.tsx'),
      'export default function RootLayout({ children }: { children: unknown }) { return children; }',
    );
    writeFileSync(
      join(tempDir, 'app/page.tsx'),
      'export default function Home() { return "home"; }',
    );
    writeFileSync(
      join(tempDir, 'app/not-found.tsx'),
      'export default function NotFound() { return "native-404"; }',
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: {
            statusCode: number;
            statusMessage: string;
            setHeader: (k: string, v: unknown) => void;
            write: (chunk: unknown) => void;
            end: (chunk?: unknown) => void;
          },
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      let capturedManifest: {
        match?: (path: string) => unknown;
        notFound?: unknown;
        rootLayout?: unknown;
      } | null = null;

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        transformIndexHtml: async (_url: string, html: string) =>
          html.replace('<head>', '<head><script type="module" src="/@vite/client"></script>'),
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              handleRpcRequest: (await import('../../packages/reknew/src/server')).handleRpcRequest,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
              handleSsr: async (_req: Request, opts: { manifest: typeof capturedManifest }) => {
                capturedManifest = opts.manifest;
                return new Response(
                  '<!doctype html><html><head></head><body><div id="root">native-404</div></body></html>',
                  {
                    status: 404,
                    headers: {
                      'content-type': 'text/html; charset=utf-8',
                      'content-security-policy': "script-src 'self' 'nonce-dev404nonce'",
                    },
                  },
                );
              },
            };
          }
          if (id.endsWith('not-found.tsx')) {
            return { default: () => 'native-404' };
          }
          if (id.endsWith('layout.tsx')) {
            return { default: ({ children }: { children: unknown }) => children };
          }
          return { default: () => 'home' };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const headers404 = new Map<string, string>();
      const chunks404: string[] = [];
      let status404 = 0;
      const resObj404 = {
        statusCode: 200,
        statusMessage: 'OK',
        setHeader: (k: string, v: unknown) => {
          headers404.set(k.toLowerCase(), String(v));
        },
        write: (c: unknown) => {
          chunks404.push(typeof c === 'string' ? c : Buffer.from(c as Uint8Array).toString('utf8'));
        },
        end: (c?: unknown) => {
          status404 = resObj404.statusCode;
          if (c) {
            chunks404.push(
              typeof c === 'string' ? c : Buffer.from(c as Uint8Array).toString('utf8'),
            );
          }
        },
      };

      await middleware?.(
        { url: '/does-not-exist', method: 'GET', headers: { accept: 'text/html' } },
        resObj404,
        () => {},
      );

      expect(status404).toBe(404);
      const manifestSnapshot = capturedManifest as {
        match?: (path: string) => unknown;
        notFound?: unknown;
        rootLayout?: unknown;
      } | null;
      expect(manifestSnapshot?.match?.('/does-not-exist')).toBeNull();
      expect(manifestSnapshot?.notFound).toBeDefined();
      expect(manifestSnapshot?.rootLayout).toBeDefined();
      const csp = headers404.get('content-security-policy') ?? '';
      expect(csp).toContain('ws:');
      expect(csp).toContain('wss:');
      const html = chunks404.join('');
      expect(html).toContain('/@vite/client');
      expect(html).toContain('nonce="dev404nonce"');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('dispatches matched app/api/items/[id]/route.ts in Vite dev server middleware for GET, POST, and 405', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-api-route-${Date.now()}`);
    mkdirSync(join(tempDir, 'app', 'api', 'items', '[id]'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function Home() { return "home"; }',
    );
    writeFileSync(
      join(tempDir, 'app', 'api', 'items', '[id]', 'route.ts'),
      'export const GET = () => new Response("stub"); export const POST = () => new Response("stub");',
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: {
            url?: string;
            method?: string;
            headers: Record<string, string>;
            [Symbol.asyncIterator]?: () => AsyncIterator<Buffer>;
          },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            const serverMod = await import('../../packages/reknew/src/server');
            return {
              handleRpcRequest: serverMod.handleRpcRequest,
              handleApiRoute: serverMod.handleApiRoute,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
              handleSsr: serverMod.handleSsr,
            };
          }
          if (id.endsWith('app/api/items/[id]/route.ts')) {
            return devApiItemsRouteMod;
          }
          return { default: () => 'home' };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const getMock = createMockMiddlewareResponse();
      let getNextCalled = false;
      await middleware?.(
        {
          url: '/api/items/42?mode=edit',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'application/json' },
        },
        getMock.res,
        () => {
          getNextCalled = true;
        },
      );
      expect(getNextCalled).toBe(false);
      expect(getMock.res.statusCode).toBe(200);
      expect(JSON.parse(getMock.text())).toEqual({ id: '42', mode: 'edit' });

      const postMock = createMockMiddlewareResponse();
      const postBody = Buffer.from(JSON.stringify({ title: 'item-42' }), 'utf8');
      await middleware?.(
        {
          url: '/api/items/42',
          method: 'POST',
          headers: {
            host: 'localhost:5173',
            'content-type': 'application/json',
            accept: 'application/json',
          },
          async *[Symbol.asyncIterator]() {
            yield postBody;
          },
        },
        postMock.res,
        () => {},
      );
      expect(postMock.res.statusCode).toBe(201);
      expect(JSON.parse(postMock.text())).toEqual({
        created: true,
        id: '42',
        body: { title: 'item-42' },
      });

      const delMock = createMockMiddlewareResponse();
      let delNextErr: unknown;
      await middleware?.(
        {
          url: '/api/items/42',
          method: 'DELETE',
          headers: { host: 'localhost:5173', accept: '*/*' },
          async *[Symbol.asyncIterator]() {},
        },
        delMock.res,
        (err) => {
          delNextErr = err;
        },
      );
      expect(delNextErr).toBeUndefined();
      expect(delMock.res.statusCode).toBe(405);
      expect(delMock.headers.get('allow')).toBe('GET, HEAD, POST, OPTIONS');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('emits middleware in virtual:reknew/server-manifest and enforces app/middleware.ts in Vite dev middleware', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-middleware-${Date.now()}`);
    mkdirSync(join(tempDir, 'app', 'protected'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function Home() { return "home"; }',
    );
    writeFileSync(
      join(tempDir, 'app', 'protected', 'page.tsx'),
      'export default function Protected() { return "secret"; }',
    );
    writeFileSync(
      join(tempDir, 'app', 'middleware.ts'),
      `export const config = { matcher: ['/protected/:path*'] };
export default function middleware() {
  return new Response('Unauthorized', { status: 401 });
}`,
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const load = plugin.load as (id: string) => string | null;
      const serverManifestCode = load('\0virtual:reknew/server-manifest') ?? '';
      expect(serverManifestCode).toContain('/app/middleware.ts');
      expect(serverManifestCode).toContain('middleware:');

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      let handleSsrCalls = 0;
      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            const serverMod = await import('../../packages/reknew/src/server');
            return {
              handleRpcRequest: serverMod.handleRpcRequest,
              handleApiRoute: serverMod.handleApiRoute,
              runMiddleware: serverMod.runMiddleware,
              matchesMiddlewarePattern: serverMod.matchesMiddlewarePattern,
              createRequestContext: serverMod.createRequestContext,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
              handleSsr: async () => {
                handleSsrCalls += 1;
                return new Response('<!doctype html><html><head></head><body>OK</body></html>', {
                  status: 200,
                  headers: { 'content-type': 'text/html; charset=utf-8' },
                });
              },
            };
          }
          if (id.endsWith('app/middleware.ts')) {
            return {
              config: { matcher: ['/protected/:path*'] },
              default: () => new Response('Unauthorized', { status: 401 }),
            };
          }
          return { default: () => 'home' };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const blockedMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/protected',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'text/html' },
        },
        blockedMock.res,
        () => {},
      );
      expect(blockedMock.res.statusCode).toBe(401);
      expect(blockedMock.text()).toBe('Unauthorized');
      expect(handleSsrCalls).toBe(0);

      const okMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'text/html' },
        },
        okMock.res,
        () => {},
      );
      expect(okMock.res.statusCode).toBe(200);
      expect(handleSsrCalls).toBe(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('skips dev HTML script injection when middleware calls next() and replaces SSR with non-HTML response', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-mw-replace-${Date.now()}`);
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function Home() { return "home"; }',
    );
    writeFileSync(
      join(tempDir, 'app', 'middleware.ts'),
      `export const config = { matcher: ['/'] };
export default async function middleware(_req, { next }) {
  await next();
  return new Response('Forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
}`,
    );

    try {
      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        transformIndexHtml: async (_url: string, html: string) =>
          html.replace('<head>', '<head><script type="module" src="/@vite/client"></script>'),
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            const serverMod = await import('../../packages/reknew/src/server');
            return {
              handleRpcRequest: serverMod.handleRpcRequest,
              handleApiRoute: serverMod.handleApiRoute,
              runMiddleware: serverMod.runMiddleware,
              matchesMiddlewarePattern: serverMod.matchesMiddlewarePattern,
              createRequestContext: serverMod.createRequestContext,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
              handleSsr: async () =>
                new Response('<!doctype html><html><head></head><body>OK</body></html>', {
                  status: 200,
                  headers: { 'content-type': 'text/html; charset=utf-8' },
                }),
            };
          }
          if (id.endsWith('app/middleware.ts')) {
            return {
              config: { matcher: ['/'] },
              default: async (_req: Request, { next }: { next: () => Promise<Response> }) => {
                await next();
                return new Response('Forbidden', {
                  status: 403,
                  headers: { 'content-type': 'text/plain' },
                });
              },
            };
          }
          return { default: () => 'home' };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const replacedMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'text/html' },
        },
        replacedMock.res,
        () => {},
      );
      expect(replacedMock.res.statusCode).toBe(403);
      expect(replacedMock.text()).toBe('Forbidden');
      expect(replacedMock.text()).not.toContain('/@vite/client');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('propagates middleware sessionUser and locals into Vite dev RPC private-batch and action handlers with SSR userScope parity', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-mw-rpc-parity-${Date.now()}`);
    const privLoaderId = `dev_mw_rpc_loader_${Date.now()}`;
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      `import { serverLoader } from 'reknew';
export const pageLoader = serverLoader(async () => ({}), { id: '${privLoaderId}', scope: 'private' });
export default function Home() { pageLoader.read({}); return 'home'; }`,
    );
    writeFileSync(
      join(tempDir, 'app', 'middleware.ts'),
      `export const config = { matcher: ['/', '/_reknew/:path*'] };
export default async function middleware(_req, { next }) {
  return next();
}`,
    );

    const privateLoader = serverLoader(
      async () => {
        const ctx = getRequestContext();
        return {
          sessionUser: ctx?.getSessionUser() ?? null,
          tenant: ctx?.get?.('tenant') ?? null,
          requestId: ctx?.requestId ?? null,
        };
      },
      {
        id: privLoaderId,
        scope: 'private',
      },
    );
    const mwAction = serverAction(
      async () => {
        const ctx = getRequestContext();
        return {
          sessionUser: ctx?.getSessionUser() ?? null,
          tenant: ctx?.get?.('tenant') ?? null,
          requestId: ctx?.requestId ?? null,
        };
      },
      {
        id: `dev_mw_rpc_action_${Date.now()}`,
      },
    );

    try {
      const plugin = reknew({
        security: { secrets: ['dev-mw-secret'] },
      });
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: {
            url?: string;
            method?: string;
            headers: Record<string, string>;
            [Symbol.asyncIterator]?: () => AsyncIterator<Buffer>;
          },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        transformIndexHtml: async (_url: string, html: string) => html,
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            const serverMod = await import('../../packages/reknew/src/server');
            return {
              handleRpcRequest: serverMod.handleRpcRequest,
              handleApiRoute: serverMod.handleApiRoute,
              runMiddleware: serverMod.runMiddleware,
              matchesMiddlewarePattern: serverMod.matchesMiddlewarePattern,
              createRequestContext: serverMod.createRequestContext,
              getRequestContext: serverMod.getRequestContext,
              getAllServerLoaders: serverMod.getAllServerLoaders,
              getAllServerActions: serverMod.getAllServerActions,
              handleSsr: serverMod.handleSsr,
            };
          }
          if (id.endsWith('app/middleware.ts')) {
            return {
              config: { matcher: ['/', '/_reknew/:path*'] },
              default: async (
                _req: Request,
                ctx: {
                  setSessionUser: (user: unknown) => void;
                  set: (key: string, value: unknown) => void;
                  next: () => Promise<Response>;
                },
              ) => {
                ctx.setSessionUser({ id: 'mw_u42' });
                ctx.set('tenant', 'dev-acme');
                return ctx.next();
              },
            };
          }
          const React = await import('react');
          return {
            default: () => React.createElement('div', null, 'home'),
            pageLoader: privateLoader,
          };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const ssrMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'text/html' },
        },
        ssrMock.res,
        () => {},
      );
      expect(ssrMock.res.statusCode).toBe(200);
      const ssrHtml = ssrMock.text();
      const cacheMatch = ssrHtml.match(
        /<script[^>]*id="__REKNEW_CACHE__"[^>]*>([\s\S]*?)<\/script>/,
      );
      expect(cacheMatch).not.toBeNull();
      const ssrCacheJson = JSON.parse(cacheMatch?.[1] ?? '{}') as { userScope?: string };
      expect(ssrCacheJson.userScope).toMatch(/^hmac_/);

      const batchMock = createMockMiddlewareResponse();
      const batchBody = Buffer.from(
        JSON.stringify({ loaders: [{ loaderId: privateLoader.id, args: {} }] }),
        'utf8',
      );
      await middleware?.(
        {
          url: '/_reknew/private-batch',
          method: 'POST',
          headers: {
            host: 'localhost:5173',
            origin: 'http://localhost:5173',
            'content-type': 'application/json',
            'x-reknew-request': '1',
            accept: 'application/json',
          },
          async *[Symbol.asyncIterator]() {
            yield batchBody;
          },
        },
        batchMock.res,
        () => {},
      );
      expect(batchMock.res.statusCode).toBe(200);
      const batchJson = JSON.parse(batchMock.text()) as {
        userScope?: string;
        updated: Record<
          string,
          { data?: { sessionUser?: unknown; tenant?: unknown; requestId?: string | null } }
        >;
      };
      expect(batchJson.userScope).toBe(ssrCacheJson.userScope);
      const batchEntry = Object.values(batchJson.updated)[0];
      expect(batchEntry?.data?.sessionUser).toEqual({ id: 'mw_u42' });
      expect(batchEntry?.data?.tenant).toBe('dev-acme');
      expect(batchEntry?.data?.requestId).toBeTruthy();

      const actionMock = createMockMiddlewareResponse();
      const actionBody = Buffer.from(JSON.stringify({ args: { ok: true } }), 'utf8');
      await middleware?.(
        {
          url: `/_reknew/action/${mwAction.id}`,
          method: 'POST',
          headers: {
            host: 'localhost:5173',
            origin: 'http://localhost:5173',
            'content-type': 'application/json',
            'x-reknew-request': '1',
            accept: 'application/json',
          },
          async *[Symbol.asyncIterator]() {
            yield actionBody;
          },
        },
        actionMock.res,
        () => {},
      );
      expect(actionMock.res.statusCode).toBe(200);
      const actionJson = JSON.parse(actionMock.text()) as {
        userScope?: string;
        actionResult?: { sessionUser?: unknown; tenant?: unknown; requestId?: string | null };
      };
      expect(actionJson.userScope).toBe(ssrCacheJson.userScope);
      expect(actionJson.actionResult?.sessionUser).toEqual({ id: 'mw_u42' });
      expect(actionJson.actionResult?.tenant).toBe('dev-acme');
      expect(actionJson.actionResult?.requestId).toBeTruthy();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('applies ReknewConfig.server hooks to Vite dev SSR and private-batch without calling getSessionUser on public loader RPC', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-server-config-${Date.now()}`);
    const pubLoaderId = `dev_srv_pub_loader_${Date.now()}`;
    const privLoaderId = `dev_srv_priv_loader_${Date.now()}`;
    mkdirSync(join(tempDir, 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      `import { serverLoader } from 'reknew';
export const pageLoader = serverLoader(async () => ({}), { id: '${privLoaderId}', scope: 'private' });
export default function Home() { pageLoader.read({}); return 'home'; }`,
    );
    writeFileSync(
      join(tempDir, 'reknew.config.mjs'),
      `export default {
  security: { secrets: ['cfg-secret'] },
  server: {
    getSessionUser: () => ({ id: 'from_config_should_be_overridden' }),
  },
};`,
    );

    const publicLoader = serverLoader(
      async () => {
        return {
          publicOk: true,
        };
      },
      {
        id: pubLoaderId,
        scope: 'public',
      },
    );
    const privateLoader = serverLoader(
      async () => {
        const ctx = getRequestContext();
        return {
          sessionUser: ctx?.getSessionUser() ?? null,
          cookies: ctx?.getCookies() ?? null,
        };
      },
      {
        id: privLoaderId,
        scope: 'private',
      },
    );

    const getSessionUserSpy = vi.fn(async () => ({ id: 'srv_u99' }));

    try {
      const plugin = reknew({
        server: {
          getSessionUser: getSessionUserSpy,
        },
      });
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: {
            url?: string;
            method?: string;
            headers: Record<string, string>;
            [Symbol.asyncIterator]?: () => AsyncIterator<Buffer>;
          },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        transformIndexHtml: async (_url: string, html: string) => html,
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            const serverMod = await import('../../packages/reknew/src/server');
            return {
              handleRpcRequest: serverMod.handleRpcRequest,
              handleApiRoute: serverMod.handleApiRoute,
              runMiddleware: serverMod.runMiddleware,
              matchesMiddlewarePattern: serverMod.matchesMiddlewarePattern,
              createRequestContext: serverMod.createRequestContext,
              getRequestContext: serverMod.getRequestContext,
              getAllServerLoaders: serverMod.getAllServerLoaders,
              getAllServerActions: serverMod.getAllServerActions,
              handleSsr: serverMod.handleSsr,
            };
          }
          const React = await import('react');
          return {
            default: () => React.createElement('div', null, 'home'),
            pageLoader: privateLoader,
          };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const publicMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: `/_reknew/loader/${publicLoader.id}?args=${encodeURIComponent(JSON.stringify({}))}`,
          method: 'GET',
          headers: {
            host: 'localhost:5173',
            cookie: 'sid=secret',
            'x-reknew-request': '1',
            accept: 'application/json',
          },
        },
        publicMock.res,
        () => {},
      );
      expect(publicMock.res.statusCode).toBe(200);
      expect(getSessionUserSpy).toHaveBeenCalledTimes(0);
      const pubJson = JSON.parse(publicMock.text()) as {
        data?: { publicOk?: boolean };
      };
      expect(pubJson.data).toEqual({
        publicOk: true,
      });

      const batchMock = createMockMiddlewareResponse();
      const batchBody = Buffer.from(
        JSON.stringify({ loaders: [{ loaderId: privateLoader.id, args: {} }] }),
        'utf8',
      );
      await middleware?.(
        {
          url: '/_reknew/private-batch',
          method: 'POST',
          headers: {
            host: 'localhost:5173',
            origin: 'http://localhost:5173',
            cookie: 'sid=secret',
            'content-type': 'application/json',
            'x-reknew-request': '1',
            accept: 'application/json',
          },
          async *[Symbol.asyncIterator]() {
            yield batchBody;
          },
        },
        batchMock.res,
        () => {},
      );
      expect(batchMock.res.statusCode).toBe(200);
      expect(getSessionUserSpy).toHaveBeenCalledTimes(1);
      const batchJson = JSON.parse(batchMock.text()) as {
        userScope?: string;
        updated: Record<
          string,
          { data?: { sessionUser?: unknown; cookies?: Record<string, string> } }
        >;
      };
      expect(batchJson.userScope).toMatch(/^hmac_/);
      const batchEntry = Object.values(batchJson.updated)[0];
      expect(batchEntry?.data?.sessionUser).toEqual({ id: 'srv_u99' });
      expect(batchEntry?.data?.cookies).toEqual({ sid: 'secret' });

      const ssrMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'text/html' },
        },
        ssrMock.res,
        () => {},
      );
      expect(ssrMock.res.statusCode).toBe(200);
      expect(getSessionUserSpy).toHaveBeenCalledTimes(2);
      const cacheMatch = ssrMock
        .text()
        .match(/<script[^>]*id="__REKNEW_CACHE__"[^>]*>([\s\S]*?)<\/script>/);
      const ssrCacheJson = JSON.parse(cacheMatch?.[1] ?? '{}') as { userScope?: string };
      expect(ssrCacheJson.userScope).toBe(batchJson.userScope);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('forwards server.getHeaders and memoryCache invalidate() to dev API routes and server.lang/buildId to dev 404 responses', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-parity-${Date.now()}`);
    mkdirSync(join(tempDir, 'app', 'api', 'items', '[id]'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function Home() { return "home"; }',
    );
    writeFileSync(
      join(tempDir, 'app', 'not-found.tsx'),
      'export default function NotFound() { return "dev-404"; }',
    );
    writeFileSync(
      join(tempDir, 'app', 'api', 'items', '[id]', 'route.ts'),
      'export const GET = () => new Response("stub");',
    );

    try {
      const { getRequestContext, handleApiRoute, handleSsr, invalidate } = await import(
        '../../packages/reknew/src/server'
      );
      const apiRouteHandlers = {
        GET: (_req: Request, ctx: { params: Record<string, string> }) => {
          const reqCtx = getRequestContext();
          invalidate('dev-api-tag');
          return Response.json({
            id: ctx.params.id,
            customHeader: reqCtx?.getHeaders().get('x-custom') ?? null,
          });
        },
      };

      const plugin = reknew({
        server: {
          lang: 'ko',
          buildId: 'dev-b1',
          getHeaders: (req: Request) => {
            const headers = new Headers(req.headers);
            headers.set('x-custom', 'from-server-hook');
            return headers;
          },
        },
      });
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              handleApiRoute,
              handleSsr,
              getAllServerLoaders: () => new Map(),
              getAllServerActions: () => new Map(),
            };
          }
          if (id.endsWith('app/api/items/[id]/route.ts')) {
            return apiRouteHandlers;
          }
          if (id.endsWith('not-found.tsx')) {
            return { default: () => 'dev-404' };
          }
          return { default: () => 'home' };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const apiMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/api/items/77',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'application/json' },
        },
        apiMock.res,
        () => {},
      );
      expect(apiMock.res.statusCode).toBe(200);
      expect(JSON.parse(apiMock.text())).toEqual({
        id: '77',
        customHeader: 'from-server-hook',
      });

      const nfMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/missing-route-xyz',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'text/html' },
        },
        nfMock.res,
        () => {},
      );
      expect(nfMock.res.statusCode).toBe(404);
      const nfHtml = nfMock.text();
      expect(nfHtml).toContain('<html lang="ko">');
      expect(nfHtml).toContain('"buildId":"dev-b1"');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('re-resolves manifest on middleware rewrite and forwards platform.formatCdnHeaders in dev server', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-rewrite-plat-${Date.now()}`);
    mkdirSync(join(tempDir, 'app', 'promo'), { recursive: true });
    mkdirSync(join(tempDir, 'app', 'target'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'middleware.ts'),
      'export default async function mw(req, ctx) { return ctx.next(); }',
    );
    writeFileSync(
      join(tempDir, 'app', 'promo', 'page.tsx'),
      'export default function PromoPage() { return "Promo"; }',
    );
    writeFileSync(
      join(tempDir, 'app', 'target', 'page.tsx'),
      'export default function TargetPage() { return "Rewritten Target"; }',
    );

    try {
      const { handleApiRoute, handleRpcRequest, handleSsr } = await import(
        '../../packages/reknew/src/server'
      );
      const { serverLoader } = await import('../../packages/reknew/src/server/loader-action');
      const devPlatPubLoader = serverLoader(async () => ({ items: [1] }), {
        id: 'devPlatPubLoader',
        scope: 'public',
      });
      const devMiddlewareMod = {
        default: async (
          req: Request,
          mwCtx: {
            rewrite: (path: string) => Promise<Response>;
            next: () => Promise<Response>;
          },
        ) => {
          if (new URL(req.url).pathname === '/promo') {
            return mwCtx.rewrite('/target');
          }
          return mwCtx.next();
        },
      };

      const plugin = reknew({
        platform: {
          name: 'dev-plat',
          formatCdnHeaders: () => ({ 'X-Dev-Plat': '1' }),
        },
      });
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: { url?: string; method?: string; headers: Record<string, string> },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        ssrLoadModule: async (id: string) => {
          if (id === 'reknew/server') {
            return {
              handleApiRoute,
              handleRpcRequest,
              handleSsr,
              getAllServerLoaders: () => new Map([['devPlatPubLoader', devPlatPubLoader]]),
              getAllServerActions: () => new Map(),
            };
          }
          if (id.endsWith('app/middleware.ts')) {
            return devMiddlewareMod;
          }
          if (id.endsWith('app/promo/page.tsx')) {
            return { default: () => 'Promo' };
          }
          if (id.endsWith('app/target/page.tsx')) {
            return { default: () => 'Rewritten Target' };
          }
          return { default: () => 'Fallback' };
        },
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const rewriteMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/promo',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'text/html' },
        },
        rewriteMock.res,
        () => {},
      );
      expect(rewriteMock.res.statusCode).toBe(200);
      expect(rewriteMock.text()).toContain('Rewritten Target');

      const pubLoaderMock = createMockMiddlewareResponse();
      await middleware?.(
        {
          url: '/_reknew/loader/devPlatPubLoader?args=%7B%7D',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: 'application/json' },
        },
        pubLoaderMock.res,
        () => {},
      );
      expect(pubLoaderMock.res.statusCode).toBe(200);
      expect(pubLoaderMock.headers.get('x-dev-plat')).toBe('1');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('routes non-HTML POST dynamic paths through app/middleware.ts while skipping static asset requests', async () => {
    const tempDir = join(tmpdir(), `reknew-dev-mw-post-${Date.now()}`);
    mkdirSync(join(tempDir, 'app', 'api', 'webhook'), { recursive: true });
    writeFileSync(
      join(tempDir, 'app', 'middleware.ts'),
      'export default async function mw(req, ctx) { return ctx.next(); }',
    );
    writeFileSync(
      join(tempDir, 'app', 'api', 'webhook', 'route.ts'),
      'export async function POST() { return new Response("ok"); }',
    );
    writeFileSync(
      join(tempDir, 'app', 'page.tsx'),
      'export default function Home() { return "home"; }',
    );

    try {
      const { handleApiRoute, handleRpcRequest, handleSsr } = await import(
        '../../packages/reknew/src/server'
      );
      const webhookPost = async (req: Request) => {
        const body = (await req.json()) as { event?: string };
        return Response.json({ received: true, event: body.event ?? null });
      };
      const devMiddlewareMod = {
        default: async (
          req: Request,
          mwCtx: {
            rewrite: (path: string) => Promise<Response>;
            next: () => Promise<Response>;
          },
        ) => {
          if (new URL(req.url).pathname === '/legacy-webhook') {
            return mwCtx.rewrite('/api/webhook');
          }
          return mwCtx.next();
        },
      };

      const plugin = reknew();
      await (plugin.configResolved as (config: { root: string; mode?: string }) => unknown)({
        root: tempDir,
        mode: 'development',
      });

      const middlewares: Array<
        (
          req: {
            url?: string;
            method?: string;
            headers: Record<string, string>;
            [Symbol.asyncIterator]?: () => AsyncIterator<Buffer>;
          },
          res: ReturnType<typeof createMockMiddlewareResponse>['res'],
          next: (err?: unknown) => void,
        ) => Promise<void> | void
      > = [];

      const ssrLoadModuleSpy = vi.fn(async (id: string) => {
        if (id === 'reknew/server') {
          return {
            handleApiRoute,
            handleRpcRequest,
            handleSsr,
            getAllServerLoaders: () => new Map(),
            getAllServerActions: () => new Map(),
          };
        }
        if (id.endsWith('app/middleware.ts')) {
          return devMiddlewareMod;
        }
        if (id.endsWith('app/api/webhook/route.ts')) {
          return { POST: webhookPost };
        }
        return { default: () => 'home' };
      });

      const mockServer = {
        middlewares: { use: (fn: (typeof middlewares)[number]) => middlewares.push(fn) },
        watcher: { on: () => {} },
        ssrLoadModule: ssrLoadModuleSpy,
      };

      await (plugin.configureServer as (s: unknown) => unknown)?.(mockServer);
      const middleware = middlewares[0];

      const staticMock = createMockMiddlewareResponse();
      const staticNext = vi.fn();
      await middleware?.(
        {
          url: '/assets/app.js',
          method: 'GET',
          headers: { host: 'localhost:5173', accept: '*/*' },
        },
        staticMock.res,
        staticNext,
      );
      expect(staticNext).toHaveBeenCalledTimes(1);
      expect(ssrLoadModuleSpy).not.toHaveBeenCalled();

      const postMock = createMockMiddlewareResponse();
      const postNext = vi.fn();
      const payload = Buffer.from(JSON.stringify({ event: 'invoice.paid' }), 'utf8');
      await middleware?.(
        {
          url: '/legacy-webhook',
          method: 'POST',
          headers: {
            host: 'localhost:5173',
            accept: 'application/json',
            'content-type': 'application/json',
          },
          async *[Symbol.asyncIterator]() {
            yield payload;
          },
        },
        postMock.res,
        postNext,
      );
      expect(postNext).not.toHaveBeenCalled();
      expect(postMock.res.statusCode).toBe(200);
      expect(JSON.parse(postMock.text())).toEqual({
        received: true,
        event: 'invoice.paid',
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
