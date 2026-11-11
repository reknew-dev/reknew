import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import { serverLoader } from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type {
  AnyServerLoader,
  DebugLogEvent,
  DebugSsrLogEvent,
  RouteManifest,
} from '../../packages/reknew/src/types';

describe('SSR remaining TTL calculation on static and hybrid cache hits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('computes remaining TTL in headers and debug log when static full-page cache hits', async () => {
    const memoryCache = createServerMemoryCache();
    const logs: DebugLogEvent[] = [];
    const onLog = (event: DebugLogEvent) => {
      logs.push(event);
    };

    const staticLoader = serverLoader(
      async () => ({ items: ['item1', 'item2'] }),
      {
        id: 'staticProductLoader',
        scope: 'public',
        serverStaleTime: 600_000,
      },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/products') {
          return {
            id: 'products_route',
            pattern: '^/products$',
            params: {},
            component: () => <div>Products</div>,
            loaders: [staticLoader as unknown as AnyServerLoader],
          };
        }
        return null;
      },
    };

    const req1 = new Request('http://localhost/products', {
      headers: { accept: 'text/html' },
    });
    const res1 = await handleSsr(req1, {
      manifest,
      serverMemoryCache: memoryCache,
      debug: true,
      onLog,
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('Cache-Control')).toContain('s-maxage=600');

    expect(logs.length).toBe(1);
    const log1 = logs[0] as DebugSsrLogEvent;
    expect(log1.status).toBe('MISS');
    expect(log1.ttlSeconds).toBe(600);
    expect(log1.loaders?.[0]?.ttlSeconds).toBe(600);

    vi.setSystemTime(Date.now() + 100_000);

    const req2 = new Request('http://localhost/products', {
      headers: { accept: 'text/html' },
    });
    const res2 = await handleSsr(req2, {
      manifest,
      serverMemoryCache: memoryCache,
      debug: true,
      onLog,
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get('Cache-Control')).toContain('s-maxage=500');

    expect(logs.length).toBe(2);
    const log2 = logs[1] as DebugSsrLogEvent;
    expect(log2.status).toBe('HIT');
    expect(log2.ttlSeconds).toBe(500);
    expect(log2.loaders?.[0]?.status).toBe('HIT');
    expect(log2.loaders?.[0]?.ttlSeconds).toBe(500);
  });

  it('computes remaining TTL in debug log and loaders when hybrid PPR shell cache hits', async () => {
    const memoryCache = createServerMemoryCache();
    const logs: DebugLogEvent[] = [];
    const onLog = (event: DebugLogEvent) => {
      logs.push(event);
    };

    const pubLoader = serverLoader(
      async () => ({ catalog: 'Tech' }),
      {
        id: 'hybridPubLoader',
        scope: 'public',
        serverStaleTime: 600_000,
      },
    );

    const privLoader = serverLoader(
      async () => ({ user: 'Alice' }),
      {
        id: 'hybridPrivLoader',
        scope: 'private',
        staleTime: 5_000,
      },
    );

    const manifest: RouteManifest = {
      routes: [],
      match: (pathname) => {
        if (pathname === '/hybrid') {
          return {
            id: 'hybrid_route',
            pattern: '^/hybrid$',
            params: {},
            component: () => (
              <div>
                <span>Tech</span>
                <React.Suspense fallback={<div>Loading user...</div>}>
                  <div>User</div>
                </React.Suspense>
              </div>
            ),
            loaders: [
              pubLoader as unknown as AnyServerLoader,
              privLoader as unknown as AnyServerLoader,
            ],
          };
        }
        return null;
      },
    };

    const req1 = new Request('http://localhost/hybrid', {
      headers: { accept: 'text/html' },
    });
    const res1 = await handleSsr(req1, {
      manifest,
      serverMemoryCache: memoryCache,
      debug: true,
      onLog,
    });
    expect(res1.status).toBe(200);

    expect(logs.length).toBe(1);
    const log1 = logs[0] as DebugSsrLogEvent;
    expect(log1.mode).toBe('HYBRID');
    expect(log1.shellStatus).toBe('MISS');
    expect(log1.ttlSeconds).toBe(600);
    expect(log1.loaders?.[0]?.ttlSeconds).toBe(600);

    vi.setSystemTime(Date.now() + 150_000);

    const req2 = new Request('http://localhost/hybrid', {
      headers: { accept: 'text/html' },
    });
    const res2 = await handleSsr(req2, {
      manifest,
      serverMemoryCache: memoryCache,
      debug: true,
      onLog,
    });
    expect(res2.status).toBe(200);

    expect(logs.length).toBe(2);
    const log2 = logs[1] as DebugSsrLogEvent;
    expect(log2.mode).toBe('HYBRID');
    expect(log2.shellStatus).toBe('HIT');
    expect(log2.ttlSeconds).toBe(450);
    expect(log2.loaders?.[0]?.status).toBe('HIT');
    expect(log2.loaders?.[0]?.ttlSeconds).toBe(450);
  });
});
