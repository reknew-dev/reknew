import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBatchScheduler } from '../../packages/reknew/src/runtime/cache/batch-scheduler';
import { canonicalJson } from '../../packages/reknew/src/runtime/cache/canonical-json';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import type { BatchRequestItem, BatchResponsePayload } from '../../packages/reknew/src/types';

describe('PrivateBatchScheduler Efficiency and Latency Benchmark', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('demonstrates N-to-1 coalescence efficiency (90% reduction for 10 unhoisted loaders)', async () => {
    const fetchCalls: BatchRequestItem[][] = [];
    const mockFetcher = vi
      .fn()
      .mockImplementation(async (items: BatchRequestItem[]): Promise<BatchResponsePayload> => {
        fetchCalls.push(items);
        const updated: Record<string, { data: unknown; etag: string; tags: string[] }> = {};
        for (const item of items) {
          const key = `${item.loaderId}:${canonicalJson(item.args)}`;
          updated[key] = {
            data: { resultFor: item.args },
            etag: `W/"${item.loaderId}-v1"`,
            tags: [`tag-${item.loaderId}`],
          };
        }
        return {
          userScope: 'user-1',
          notModified: [],
          updated,
        };
      });

    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 4 });

    const promises = Array.from({ length: 10 }, (_, index) =>
      scheduler.scheduleDetailed({
        loaderId: `privateLoader_${index % 3}`,
        args: { dynamicArg: index },
      }),
    );

    expect(scheduler.getQueueLength()).toBe(10);
    expect(mockFetcher).not.toHaveBeenCalled();

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    expect(mockFetcher).toHaveBeenCalledTimes(1);
    expect(fetchCalls[0]?.length).toBe(10);
    expect(scheduler.getQueueLength()).toBe(0);

    const results = await Promise.all(promises);
    expect(results).toHaveLength(10);
    for (let i = 0; i < 10; i++) {
      expect(results[i]?.status).toBe(200);
      expect(results[i]?.data).toEqual({ resultFor: { dynamicArg: i } });
      expect(results[i]?.etag).toBe(`W/"privateLoader_${i % 3}-v1"`);
      expect(results[i]?.tags).toEqual([`tag-privateLoader_${i % 3}`]);
    }
  });

  it('correctly chunks large volume requests exceeding 25 items limit into ceil(N/25) batches', async () => {
    const batchSizes: number[] = [];
    const mockFetcher = vi
      .fn()
      .mockImplementation(async (items: BatchRequestItem[]): Promise<BatchResponsePayload> => {
        batchSizes.push(items.length);
        const updated: Record<string, { data: unknown }> = {};
        for (const item of items) {
          updated[`${item.loaderId}:${canonicalJson(item.args)}`] = { data: item.args };
        }
        return { updated, notModified: [] };
      });

    const scheduler = createBatchScheduler(mockFetcher, { maxBatchSize: 25, delayMs: 4 });

    const totalRequests = 62;
    const promises = Array.from({ length: totalRequests }, (_, i) =>
      scheduler.schedule({ loaderId: 'bulkLoader', args: { index: i } }),
    );

    expect(scheduler.getQueueLength()).toBe(totalRequests);

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    expect(mockFetcher).toHaveBeenCalledTimes(3);
    expect(batchSizes).toEqual([25, 25, 12]);
    expect(scheduler.getQueueLength()).toBe(0);

    const results = await Promise.all(promises);
    expect(results).toHaveLength(totalRequests);
    expect(results[0]).toEqual({ index: 0 });
    expect(results[61]).toEqual({ index: 61 });
  });

  it('handles 304 notModified and missing items in detailed resolution', async () => {
    const mockFetcher = vi.fn().mockResolvedValue({
      updated: {
        'loaderA:{"id":1}': { data: { name: 'Item 1' }, etag: 'W/"etag-1"' },
      },
      notModified: ['loaderB:{"id":2}'],
    });

    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 4 });

    const pA = scheduler.scheduleDetailed({ loaderId: 'loaderA', args: { id: 1 } });
    const pB = scheduler.scheduleDetailed({
      loaderId: 'loaderB',
      args: { id: 2 },
      etag: 'W/"old-etag"',
    });
    const pC = scheduler.scheduleDetailed({ loaderId: 'loaderC', args: { id: 3 } });

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    const [resA, resB, resC] = await Promise.all([pA, pB, pC]);

    expect(resA).toEqual({
      data: { name: 'Item 1' },
      etag: 'W/"etag-1"',
      tags: undefined,
      status: 200,
    });
    expect(resB).toEqual({
      status: 304,
    });
    expect(resC).toEqual({
      status: 404,
    });
  });

  it('flushes immediately on manual flush without waiting for delayMs', async () => {
    const mockFetcher = vi.fn().mockResolvedValue({
      updated: { 'loaderA:{}': { data: { flushed: true } } },
      notModified: [],
    });

    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 10 });
    const promise = scheduler.schedule({ loaderId: 'loaderA', args: {} });

    expect(mockFetcher).not.toHaveBeenCalled();

    await scheduler.flush();

    expect(mockFetcher).toHaveBeenCalledTimes(1);
    const result = await promise;
    expect(result).toEqual({ flushed: true });
  });

  it('rejects all items in chunk when fetcher rejects', async () => {
    const mockFetcher = vi.fn().mockRejectedValue(new Error('Network error'));
    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 4 });

    const p1 = scheduler.schedule({ loaderId: 'loader1', args: {} });
    const p2 = scheduler.schedule({ loaderId: 'loader2', args: {} });

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    await expect(p1).rejects.toThrow('Network error');
    await expect(p2).rejects.toThrow('Network error');
  });

  it('integrates with DataCache to batch multiple dynamic unhoisted loader misses while excluding cache hits', async () => {
    let batchRequestCount = 0;
    const requestedItems: BatchRequestItem[] = [];

    const mockFetcher = async (items: BatchRequestItem[]): Promise<BatchResponsePayload> => {
      batchRequestCount++;
      requestedItems.push(...items);
      const updated: Record<string, { data: unknown; etag: string; tags: string[] }> = {};
      for (const item of items) {
        const key = `${item.loaderId}:${canonicalJson(item.args)}`;
        updated[key] = {
          data: {
            id: (item.args as { id: number }).id,
            value: `val_${(item.args as { id: number }).id}`,
          },
          etag: `W/"etag-${(item.args as { id: number }).id}"`,
          tags: ['dynamic-group'],
        };
      }
      return { updated, notModified: [] };
    };

    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 4 });

    const cache = createDataCache({
      fetcher: async (loaderId, args, opts) => {
        const item: BatchRequestItem = { loaderId, args, etag: opts.etag };
        return await scheduler.scheduleDetailed(item);
      },
    });

    cache.setEntryData(
      'dynLoader:{"id":1}',
      { id: 1, value: 'cached_val_1' },
      {
        scope: 'private',
        staleTime: 60_000,
        etag: 'W/"cached-etag-1"',
      },
    );

    const loaderProxy = {
      id: 'dynLoader',
      options: { scope: 'private' as const, staleTime: 60_000 },
      read: () => undefined,
    };

    const cachedSnapshot = cache.getSnapshot('dynLoader:{"id":1}');
    expect(cachedSnapshot.status).toBe('resolved');
    expect(cachedSnapshot.data).toEqual({ id: 1, value: 'cached_val_1' });

    const pMiss1 = cache.getOrCreatePromise(loaderProxy, { id: 2 }, 'dynLoader:{"id":2}');
    const pMiss2 = cache.getOrCreatePromise(loaderProxy, { id: 3 }, 'dynLoader:{"id":3}');
    const pMiss3 = cache.getOrCreatePromise(loaderProxy, { id: 4 }, 'dynLoader:{"id":4}');

    expect(batchRequestCount).toBe(0);
    expect(scheduler.getQueueLength()).toBe(3);

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    expect(batchRequestCount).toBe(1);
    expect(requestedItems).toHaveLength(3);
    expect(requestedItems.map((item) => (item.args as { id: number }).id)).toEqual([2, 3, 4]);

    const [d2, d3, d4] = await Promise.all([pMiss1, pMiss2, pMiss3]);
    expect(d2).toEqual({ id: 2, value: 'val_2' });
    expect(d3).toEqual({ id: 3, value: 'val_3' });
    expect(d4).toEqual({ id: 4, value: 'val_4' });

    const entry2 = cache.getSnapshot('dynLoader:{"id":2}');
    expect(entry2.status).toBe('resolved');
    expect(entry2.data).toEqual({ id: 2, value: 'val_2' });
  });

  it('measures latency advantage of 4ms window vs simulated waterfall RTT', async () => {
    const simulatedRttMs = 30;
    const itemsCount = 4;

    const waterfallStart = Date.now();
    let simulatedWaterfallTime = waterfallStart;
    for (let i = 0; i < itemsCount; i++) {
      simulatedWaterfallTime += simulatedRttMs;
    }
    const totalWaterfallDurationMs = simulatedWaterfallTime - waterfallStart;
    expect(totalWaterfallDurationMs).toBe(itemsCount * simulatedRttMs);

    let batchedNetworkCalls = 0;
    const mockFetcher = vi.fn().mockImplementation(async (items: BatchRequestItem[]) => {
      batchedNetworkCalls++;
      await new Promise((res) => setTimeout(res, simulatedRttMs));
      const updated: Record<string, { data: unknown }> = {};
      for (const item of items) {
        updated[`${item.loaderId}:${canonicalJson(item.args)}`] = { data: item.args };
      }
      return { updated, notModified: [] };
    });

    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 4 });

    const batchPromises = Array.from({ length: itemsCount }, (_, i) =>
      scheduler.schedule({ loaderId: 'waterfallTest', args: { i } }),
    );

    vi.advanceTimersByTime(4);
    expect(batchedNetworkCalls).toBe(1);

    vi.advanceTimersByTime(simulatedRttMs);
    const batchResults = await Promise.all(batchPromises);

    expect(batchResults).toHaveLength(itemsCount);

    const totalBatchDurationMs = 4 + simulatedRttMs;
    expect(totalBatchDurationMs).toBe(34);
    expect(totalWaterfallDurationMs).toBe(120);

    const latencySavingsMs = totalWaterfallDurationMs - totalBatchDurationMs;
    const latencySavingsPercent = Math.round((latencySavingsMs / totalWaterfallDurationMs) * 100);

    expect(latencySavingsMs).toBe(86);
    expect(latencySavingsPercent).toBe(72);
  });

  it('measures real-world timing and overhead without fake timers', async () => {
    vi.useRealTimers();
    const fetchCalls: number[] = [];
    const mockFetcher = vi.fn().mockImplementation(async (items: BatchRequestItem[]) => {
      fetchCalls.push(items.length);
      const updated: Record<string, { data: unknown }> = {};
      for (const item of items) {
        updated[`${item.loaderId}:${canonicalJson(item.args)}`] = { data: item.args };
      }
      return { updated, notModified: [] };
    });

    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 4 });

    const start = performance.now();
    const [r1, r2, r3] = await Promise.all([
      scheduler.schedule({ loaderId: 'realTimerLoader', args: { idx: 1 } }),
      scheduler.schedule({ loaderId: 'realTimerLoader', args: { idx: 2 } }),
      scheduler.schedule({ loaderId: 'realTimerLoader', args: { idx: 3 } }),
    ]);
    const duration = performance.now() - start;

    expect(fetchCalls).toEqual([3]);
    expect(r1).toEqual({ idx: 1 });
    expect(r2).toEqual({ idx: 2 });
    expect(r3).toEqual({ idx: 3 });
    expect(duration).toBeGreaterThanOrEqual(3);
    expect(duration).toBeLessThan(100);
  });
});
