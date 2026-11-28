import React, { Suspense } from 'react';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { handleAction } from '../../packages/reknew/src/server/handlers/action-handler';
import { handlePrivateBatch } from '../../packages/reknew/src/server/handlers/private-batch';
import { handlePublicLoader } from '../../packages/reknew/src/server/handlers/public-loader';
import { handleSsr } from '../../packages/reknew/src/server/handlers/ssr-handler';
import {
  createTag,
  invalidate,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import type { RouteManifest } from '../../packages/reknew/src/types';

export interface ThroughputMetrics {
  avgMs: number;
  p95Ms: number;
  rps: number;
  speedupVsUncached: number;
}

export interface ServerThroughputBenchmarkResult {
  iterations: number;
  payloadItems: number;
  uncachedSsr: ThroughputMetrics;
  reknewStaticShell: ThroughputMetrics;
  reknewStreamingShell: ThroughputMetrics;
}

export interface BandwidthEndpointSummary {
  totalRequests: number;
  totalBytes: number;
}

export interface NavigationBandwidthBenchmarkResult {
  baseline: BandwidthEndpointSummary;
  reknew: BandwidthEndpointSummary;
  byteSavingsPercent: number;
  requestSavingsPercent: number;
}

function computeStats(samplesMs: number[], baselineAvgMs?: number): ThroughputMetrics {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = samplesMs.reduce((acc, v) => acc + v, 0);
  const avgMs = samplesMs.length > 0 ? sum / samplesMs.length : 0;
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const p95Ms = sorted[p95Idx] ?? avgMs;
  const rps = avgMs > 0 ? 1000 / avgMs : 0;
  const speedupVsUncached = baselineAvgMs !== undefined && avgMs > 0 ? baselineAvgMs / avgMs : 1;
  return {
    avgMs,
    p95Ms,
    rps,
    speedupVsUncached,
  };
}

let currentBenchProducts: Array<{
  id: string;
  name: string;
  price: number;
  description: string;
}> = [];

const benchPublicListLoader = serverLoader(async () => currentBenchProducts, {
  id: 'benchPublicListLoader',
  scope: 'public',
  serverStaleTime: 600_000,
});

const benchPrivateProfileLoader = serverLoader(
  async () => ({ userId: 'u-1', name: 'Bench User', tier: 'Pro' }),
  {
    id: 'benchPrivateProfileLoader',
    scope: 'private',
  },
);

function PublicCatalogPage() {
  const items = benchPublicListLoader.read({});
  return React.createElement(
    'div',
    null,
    React.createElement('h1', null, 'Catalog'),
    React.createElement(
      'ul',
      null,
      items.map((item) =>
        React.createElement('li', { key: item.id }, `${item.name} - $${item.price}`),
      ),
    ),
  );
}

function PrivateProfileBanner() {
  const profile = benchPrivateProfileLoader.read({});
  return React.createElement('div', null, `${profile.name} (${profile.tier})`);
}

function MixedCatalogPage() {
  const items = benchPublicListLoader.read({});
  return React.createElement(
    'div',
    null,
    React.createElement(
      Suspense,
      { fallback: React.createElement('div', null, 'Loading...') },
      React.createElement(PrivateProfileBanner),
    ),
    React.createElement(
      'ul',
      null,
      items.map((item) =>
        React.createElement('li', { key: item.id }, `${item.name} - $${item.price}`),
      ),
    ),
  );
}

export async function runServerThroughputBenchmark(options?: {
  iterations?: number;
  payloadItems?: number;
}): Promise<ServerThroughputBenchmarkResult> {
  const iterations = options?.iterations ?? 100;
  const payloadItems = options?.payloadItems ?? 100;

  currentBenchProducts = Array.from({ length: payloadItems }, (_, i) => ({
    id: `prod-${i + 1}`,
    name: `Product Item #${i + 1}`,
    price: 100 + i,
    description: `High-performance product description for item ${i + 1}`,
  }));

  const manifest: RouteManifest = {
    routes: [],
    match: (pathname) => {
      if (pathname === '/public') {
        return {
          id: 'bench-public',
          pattern: '^/public$',
          params: {},
          component: PublicCatalogPage as React.ComponentType<Record<string, unknown>>,
          loaders: [benchPublicListLoader],
        };
      }
      if (pathname === '/mixed') {
        return {
          id: 'bench-mixed',
          pattern: '^/mixed$',
          params: {},
          component: MixedCatalogPage as React.ComponentType<Record<string, unknown>>,
          loaders: [benchPublicListLoader, benchPrivateProfileLoader],
        };
      }
      return null;
    },
  };

  const uncachedSamples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const res = await handleSsr(new Request('https://bench.local/public'), {
      manifest,
      shellCache: 'off',
      debug: false,
    });
    await res.text();
    uncachedSamples.push(performance.now() - start);
  }

  const staticCache = createServerMemoryCache();
  const warmupStatic = await handleSsr(new Request('https://bench.local/public'), {
    manifest,
    serverMemoryCache: staticCache,
    debug: false,
  });
  await warmupStatic.text();

  const staticSamples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const res = await handleSsr(new Request('https://bench.local/public'), {
      manifest,
      serverMemoryCache: staticCache,
      debug: false,
    });
    await res.text();
    staticSamples.push(performance.now() - start);
  }

  const shellCache = createServerMemoryCache();
  const warmupShell = await handleSsr(new Request('https://bench.local/mixed'), {
    manifest,
    serverMemoryCache: shellCache,
    debug: false,
  });
  await warmupShell.text();

  const shellSamples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const res = await handleSsr(new Request('https://bench.local/mixed'), {
      manifest,
      serverMemoryCache: shellCache,
      debug: false,
    });
    await res.text();
    shellSamples.push(performance.now() - start);
  }

  const uncachedStats = computeStats(uncachedSamples);
  const staticStats = computeStats(staticSamples, uncachedStats.avgMs);
  const shellStats = computeStats(shellSamples, uncachedStats.avgMs);

  return {
    iterations,
    payloadItems,
    uncachedSsr: uncachedStats,
    reknewStaticShell: staticStats,
    reknewStreamingShell: shellStats,
  };
}

export async function runNavigationBandwidthBenchmark(): Promise<NavigationBandwidthBenchmarkResult> {
  const postsTag = createTag(() => 'bench-posts');
  const articleTag = createTag((id: string) => `bench-article:${id}`);

  let likes = 10;
  const postsPayload = Array.from({ length: 30 }, (_, i) => ({
    id: String(i + 1),
    title: `Reknew Architecture Part ${i + 1}`,
    summary: `Detailed analysis of ETag cache negotiation and declarative server data separation (${i + 1}).`,
  }));

  const postsLoader = serverLoader(async () => ({ posts: postsPayload, likes }), {
    id: 'benchNavPostsLoader',
    scope: 'public',
    cacheTag: () => [postsTag()],
    serverStaleTime: 600_000,
    staleTime: 60_000,
  });

  const articleLoader = serverLoader(
    async (args: { postId: string }) => ({
      id: args.postId,
      title: 'Welcome to Reknew',
      body: 'X'.repeat(4096),
      likeCount: likes,
    }),
    {
      id: 'benchNavArticleLoader',
      scope: 'public',
      cacheTag: (args) => [articleTag(args.postId)],
      serverStaleTime: 600_000,
      staleTime: 60_000,
    },
  );

  const cartItemsLoader = serverLoader(
    async () => ({ items: [{ id: 'p1', name: 'Keyboard', qty: 1 }] }),
    { id: 'benchNavCartLoader', scope: 'private' },
  );

  const userSessionLoader = serverLoader(async () => ({ userId: 'u1', name: 'Antigravity User' }), {
    id: 'benchNavUserLoader',
    scope: 'private',
  });

  const likeAction = serverAction(
    async (args: { postId: string }) => {
      likes += 1;
      invalidate(articleTag(args.postId));
      invalidate(postsTag());
      return { ok: true, likes };
    },
    { id: 'benchLikeAction' },
  );

  const loaders = {
    benchNavPostsLoader: postsLoader,
    benchNavArticleLoader: articleLoader,
    benchNavCartLoader: cartItemsLoader,
    benchNavUserLoader: userSessionLoader,
  };
  const actions = { benchLikeAction: likeAction };
  const encoder = new TextEncoder();

  const measurePublicFetch = async (
    loaderId: string,
    args: Record<string, unknown>,
    ifNoneMatch?: string,
    memoryCache?: ReturnType<typeof createServerMemoryCache>,
  ): Promise<{ status: number; bytes: number; etag: string | null }> => {
    const encodedArgs = encodeURIComponent(JSON.stringify(args));
    const headers: Record<string, string> = { 'X-Reknew-Request': '1' };
    if (ifNoneMatch) {
      headers['If-None-Match'] = ifNoneMatch;
    }
    const res = await handlePublicLoader(
      new Request(`https://bench.local/_reknew/loader/${loaderId}?args=${encodedArgs}`, {
        headers,
      }),
      { loaders, memoryCache },
    );
    const bodyText = await res.text();
    return {
      status: res.status,
      bytes: encoder.encode(bodyText).byteLength,
      etag: res.headers.get('ETag'),
    };
  };

  let baselineRequests = 0;
  let baselineBytes = 0;

  const b1 = await measurePublicFetch('benchNavPostsLoader', {});
  if (b1.status !== 200) {
    throw new Error(`Expected 200 for b1, received ${b1.status}`);
  }
  baselineRequests += 1;
  baselineBytes += b1.bytes;

  const b2 = await measurePublicFetch('benchNavArticleLoader', { postId: '1' });
  if (b2.status !== 200) {
    throw new Error(`Expected 200 for b2, received ${b2.status}`);
  }
  baselineRequests += 1;
  baselineBytes += b2.bytes;

  const b3Res = await handleAction(
    new Request('https://bench.local/_reknew/action/benchLikeAction', {
      method: 'POST',
      headers: { 'X-Reknew-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ args: { postId: '1' }, activeLoaders: [] }),
    }),
    { actions, loaders },
  );
  if (b3Res.status !== 200) {
    throw new Error(`Expected 200 for b3Res, received ${b3Res.status}`);
  }
  baselineRequests += 1;
  baselineBytes += encoder.encode(await b3Res.text()).byteLength;

  const b3Refetch = await measurePublicFetch('benchNavArticleLoader', { postId: '1' });
  if (b3Refetch.status !== 200) {
    throw new Error(`Expected 200 for b3Refetch, received ${b3Refetch.status}`);
  }
  baselineRequests += 1;
  baselineBytes += b3Refetch.bytes;

  const b4 = await measurePublicFetch('benchNavPostsLoader', {});
  if (b4.status !== 200) {
    throw new Error(`Expected 200 for b4, received ${b4.status}`);
  }
  baselineRequests += 1;
  baselineBytes += b4.bytes;

  const b5 = await measurePublicFetch('benchNavArticleLoader', { postId: '1' });
  if (b5.status !== 200) {
    throw new Error(`Expected 200 for b5, received ${b5.status}`);
  }
  baselineRequests += 1;
  baselineBytes += b5.bytes;

  const b6a = await handlePrivateBatch(
    new Request('https://bench.local/_reknew/private-batch', {
      method: 'POST',
      headers: { 'X-Reknew-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ loaders: [{ loaderId: 'benchNavCartLoader', args: {} }] }),
    }),
    { loaders },
  );
  if (b6a.status !== 200) {
    throw new Error(`Expected 200 for b6a, received ${b6a.status}`);
  }
  baselineRequests += 1;
  baselineBytes += encoder.encode(await b6a.text()).byteLength;

  const b6b = await handlePrivateBatch(
    new Request('https://bench.local/_reknew/private-batch', {
      method: 'POST',
      headers: { 'X-Reknew-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ loaders: [{ loaderId: 'benchNavUserLoader', args: {} }] }),
    }),
    { loaders },
  );
  if (b6b.status !== 200) {
    throw new Error(`Expected 200 for b6b, received ${b6b.status}`);
  }
  baselineRequests += 1;
  baselineBytes += encoder.encode(await b6b.text()).byteLength;

  let reknewRequests = 0;
  let reknewBytes = 0;
  const memoryCache = createServerMemoryCache();
  const clientCache = createDataCache();

  const initialHomeFetch = await measurePublicFetch(
    'benchNavPostsLoader',
    {},
    undefined,
    memoryCache,
  );
  if (initialHomeFetch.status !== 200) {
    throw new Error(`Expected 200 for initialHomeFetch, received ${initialHomeFetch.status}`);
  }
  reknewRequests += 1;
  reknewBytes += initialHomeFetch.bytes;
  clientCache.dumpInitialData([
    {
      key: 'benchNavPostsLoader:{}',
      data: { posts: postsPayload, likes },
      etag: initialHomeFetch.etag ?? undefined,
      tags: ['bench-posts'],
      staleAt: performance.now() + 60_000,
      scope: 'public',
    },
  ]);

  const r2 = await measurePublicFetch(
    'benchNavArticleLoader',
    { postId: '1' },
    undefined,
    memoryCache,
  );
  if (r2.status !== 200) {
    throw new Error(`Expected 200 for r2, received ${r2.status}`);
  }
  reknewRequests += 1;
  reknewBytes += r2.bytes;

  const r3Res = await handleAction(
    new Request('https://bench.local/_reknew/action/benchLikeAction', {
      method: 'POST',
      headers: { 'X-Reknew-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        args: { postId: '1' },
        activeLoaders: [{ loaderId: 'benchNavArticleLoader', args: { postId: '1' } }],
      }),
    }),
    { actions, loaders, memoryCache },
  );
  if (r3Res.status !== 200) {
    throw new Error(`Expected 200 for r3Res, received ${r3Res.status}`);
  }
  reknewRequests += 1;
  const r3Text = await r3Res.text();
  reknewBytes += encoder.encode(r3Text).byteLength;
  const r3Json = JSON.parse(r3Text) as {
    updatedLoaders?: Record<string, { etag?: string }>;
  };
  const articleEtagAfterAction =
    r3Json.updatedLoaders?.['benchNavArticleLoader:{"postId":"1"}']?.etag ?? r2.etag ?? undefined;

  const homeSnap = clientCache.getSnapshot('benchNavPostsLoader:{}');
  if (homeSnap.status === 'resolved') {
    reknewBytes += 0;
  }

  const r5 = await measurePublicFetch(
    'benchNavArticleLoader',
    { postId: '1' },
    articleEtagAfterAction,
    memoryCache,
  );
  if (r5.status !== 304) {
    throw new Error(`Expected 304 for r5, received ${r5.status}`);
  }
  reknewRequests += 1;
  reknewBytes += r5.bytes;

  const r6 = await handlePrivateBatch(
    new Request('https://bench.local/_reknew/private-batch', {
      method: 'POST',
      headers: { 'X-Reknew-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        loaders: [
          { loaderId: 'benchNavCartLoader', args: {} },
          { loaderId: 'benchNavUserLoader', args: {} },
        ],
      }),
    }),
    { loaders },
  );
  if (r6.status !== 200) {
    throw new Error(`Expected 200 for r6, received ${r6.status}`);
  }
  reknewRequests += 1;
  reknewBytes += encoder.encode(await r6.text()).byteLength;

  const byteSavingsPercent =
    baselineBytes > 0 ? ((baselineBytes - reknewBytes) / baselineBytes) * 100 : 0;
  const requestSavingsPercent =
    baselineRequests > 0 ? ((baselineRequests - reknewRequests) / baselineRequests) * 100 : 0;

  return {
    baseline: { totalRequests: baselineRequests, totalBytes: baselineBytes },
    reknew: { totalRequests: reknewRequests, totalBytes: reknewBytes },
    byteSavingsPercent,
    requestSavingsPercent,
  };
}

export function formatBenchmarkMarkdown(
  serverResult: ServerThroughputBenchmarkResult,
  navResult: NavigationBandwidthBenchmarkResult,
): string {
  const rows = [
    '### Server SSR Throughput Benchmark',
    '',
    '| Mode | Avg (ms) | P95 (ms) | RPS | Speedup vs Uncached |',
    '| :--- | ---: | ---: | ---: | ---: |',
    `| Uncached SSR | ${serverResult.uncachedSsr.avgMs.toFixed(2)} | ${serverResult.uncachedSsr.p95Ms.toFixed(2)} | ${serverResult.uncachedSsr.rps.toFixed(1)} | 1.00x |`,
    `| STATIC | ${serverResult.reknewStaticShell.avgMs.toFixed(2)} | ${serverResult.reknewStaticShell.p95Ms.toFixed(2)} | ${serverResult.reknewStaticShell.rps.toFixed(1)} | ${serverResult.reknewStaticShell.speedupVsUncached.toFixed(2)}x |`,
    `| SHELL | ${serverResult.reknewStreamingShell.avgMs.toFixed(2)} | ${serverResult.reknewStreamingShell.p95Ms.toFixed(2)} | ${serverResult.reknewStreamingShell.rps.toFixed(1)} | ${serverResult.reknewStreamingShell.speedupVsUncached.toFixed(2)}x |`,
    '',
    '### Multi-Route Navigation Bandwidth Benchmark',
    '',
    '| Strategy | Total Requests | Total Bytes | Byte Savings | Request Savings |',
    '| :--- | ---: | ---: | ---: | ---: |',
    `| Uncached Baseline | ${navResult.baseline.totalRequests} | ${navResult.baseline.totalBytes} | 0.0% | 0.0% |`,
    `| Reknew | ${navResult.reknew.totalRequests} | ${navResult.reknew.totalBytes} | ${navResult.byteSavingsPercent.toFixed(1)}% | ${navResult.requestSavingsPercent.toFixed(1)}% |`,
  ];
  return rows.join('\n');
}
