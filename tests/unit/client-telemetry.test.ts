import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reknew } from '../../packages/reknew/src/compiler/vite-plugin';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import {
  createLoaderDebugEntry,
  emitClientDebugEvent,
  loadedChunks,
  recordLoadedChunks,
} from '../../packages/reknew/src/runtime/react/client-telemetry';
import type { DebugClientLogEvent } from '../../packages/reknew/src/types';

describe('Client debug telemetry and Vite dev server bridge', () => {
  beforeEach(() => {
    loadedChunks.clear();
    vi.restoreAllMocks();
  });

  it('tracks loaded chunks and partitions into HIT vs MISS', () => {
    recordLoadedChunks(['RootLayout', 'HeaderComponent']);
    expect(loadedChunks.has('RootLayout')).toBe(true);
    expect(loadedChunks.has('HeaderComponent')).toBe(true);
    expect(loadedChunks.has('ProductListPage')).toBe(false);
  });

  it('emits client debug event via fetch to /_reknew/debug in DEV mode', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    const event: DebugClientLogEvent = {
      kind: 'client',
      type: 'Hydrate',
      path: '/',
      durationMs: 3.4,
      chunks: [
        {
          status: 'CACHED',
          names: ['RootLayout', 'ProductListPage'],
          durationMs: 0.0,
        },
      ],
      loaders: [
        {
          scope: 'public',
          name: 'bannerLoader',
          status: 'CACHED',
        },
      ],
    };

    emitClientDebugEvent(event);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/_reknew/debug');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(event);
  });

  it('relays /_reknew/debug POST requests to logger in Vite dev server middleware', async () => {
    const printSpy = vi.fn();
    const plugin = reknew({
      debug: { print: printSpy },
    });

    let middlewareFn:
      | ((req: unknown, res: unknown, next: (err?: unknown) => void) => Promise<void>)
      | null = null;
    const serverMock = {
      watcher: { on: vi.fn() },
      middlewares: {
        use: (fn: (req: unknown, res: unknown, next: (err?: unknown) => void) => Promise<void>) => {
          middlewareFn = fn;
        },
      },
    };

    const configureServer = plugin.configureServer as (server: unknown) => void;
    configureServer(serverMock);

    expect(middlewareFn).not.toBeNull();

    const clientEvent: DebugClientLogEvent = {
      kind: 'client',
      type: 'CSR',
      path: '/posts/2',
      durationMs: 5.4,
      chunks: [
        {
          status: 'HIT',
          names: ['RootLayout', 'PostDetailPage'],
          durationMs: 0.0,
        },
      ],
      loaders: [
        {
          scope: 'public',
          name: 'postDetailLoader',
          args: { id: '2' },
          status: 'HIT',
          durationMs: 0.0,
          ttlSeconds: 59,
          tags: ['post:2'],
        },
      ],
    };

    const reqMock = {
      url: '/_reknew/debug',
      method: 'POST',
      headers: { host: 'localhost:3000' },
      [Symbol.asyncIterator]: async function* () {
        yield JSON.stringify(clientEvent);
      },
    };

    let responseStatus = 0;
    let responseEnded = false;
    const resMock = {
      set statusCode(val: number) {
        responseStatus = val;
      },
      get statusCode() {
        return responseStatus;
      },
      end: () => {
        responseEnded = true;
      },
    };

    const nextMock = vi.fn();

    if (middlewareFn) {
      await (middlewareFn as (req: unknown, res: unknown, next: () => void) => Promise<void>)(
        reqMock,
        resMock,
        nextMock,
      );
    }

    expect(responseStatus).toBe(204);
    expect(responseEnded).toBe(true);
    expect(printSpy).toHaveBeenCalled();
    const printedOutput = printSpy.mock.calls[0]?.[0];
    expect(printedOutput).toContain('[CSR] /posts/2');
    expect(printedOutput).toContain('RootLayout, PostDetailPage');
  });

  it('computes HIT status and positive ttlSeconds using performance.now', () => {
    const cache = createDataCache();
    const loader = { id: 'userLoader', scope: 'private', staleTime: 60_000 };
    const args = { userId: 'u1' };

    cache.setEntryData(
      cache.getMemoizedKey(loader.id, args),
      { name: 'Alice' },
      {
        staleTime: 60_000,
      },
    );

    const entry = createLoaderDebugEntry(loader, args, { cache });
    expect(entry.status).toBe('HIT');
    expect(entry.ttlSeconds).toBeGreaterThanOrEqual(59);
    expect(entry.ttlSeconds).toBeLessThanOrEqual(60);
  });

  it('supports recordLoaded: false in partitionChunks and sets ttlSeconds: 0 when staleAt is 0', async () => {
    const { loadedChunks, partitionChunks } = await import(
      '../../packages/reknew/src/runtime/react/client-telemetry'
    );
    loadedChunks.clear();

    const groups = partitionChunks(['unloaded-a.js'], 12, { recordLoaded: false });
    expect(groups).toEqual([{ status: 'MISS', names: ['unloaded-a.js'], durationMs: 12 }]);
    expect(loadedChunks.has('unloaded-a.js')).toBe(false);

    const cache = createDataCache();
    const loader = {
      id: 'zeroTtlLoader',
      options: { scope: 'public' as const, staleTime: 0, gcTime: 60_000 },
      read: () => ({ v: 1 }),
    };
    cache.setEntryData(cache.getMemoizedKey(loader.id, {}), { v: 1 }, { staleTime: 0 });
    const entry = cache.getEntry(loader, {});
    if (entry) {
      entry.staleAt = 0;
    }
    const debugEntry = createLoaderDebugEntry(loader, {}, { cache });
    expect(debugEntry.status).toBe('SWR');
    expect(debugEntry.ttlSeconds).toBe(0);
  });
});
