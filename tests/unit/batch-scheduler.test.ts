import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBatchScheduler } from '../../packages/reknew/src/runtime/cache/batch-scheduler';

describe('BatchScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('batches multiple requests scheduled within window into a single batch call', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      updated: {
        'loaderA:{"id":"1"}': { data: { a: 1 } },
        'loaderB:{"id":"2"}': { data: { b: 2 } },
      },
      notModified: [],
    });

    const scheduler = createBatchScheduler(fetcher, { delayMs: 4 });

    const p1 = scheduler.schedule({ loaderId: 'loaderA', args: { id: '1' } });
    const p2 = scheduler.schedule({ loaderId: 'loaderB', args: { id: '2' } });

    expect(fetcher).not.toHaveBeenCalled();

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith([
      { loaderId: 'loaderA', args: { id: '1' } },
      { loaderId: 'loaderB', args: { id: '2' } },
    ]);

    const res1 = await p1;
    const res2 = await p2;

    expect(res1).toEqual({ a: 1 });
    expect(res2).toEqual({ b: 2 });
  });

  it('caps batches at maximum batch size of 25', async () => {
    const fetcher = vi.fn().mockImplementation((items) => {
      const updated: Record<string, { data: unknown }> = {};
      for (const item of items) {
        updated[`${item.loaderId}:${JSON.stringify(item.args)}`] = { data: item.args };
      }
      return Promise.resolve({ updated, notModified: [] });
    });

    const scheduler = createBatchScheduler(fetcher, { maxBatchSize: 25, delayMs: 4 });

    for (let i = 0; i < 30; i++) {
      scheduler.schedule({ loaderId: 'loaderX', args: { i } });
    }

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]?.[0]?.length).toBe(25);
    expect(fetcher.mock.calls[1]?.[0]?.length).toBe(5);
  });

  it('emits waterfall diagnostic warning when warnOnWaterfall is enabled', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetcher = vi.fn().mockResolvedValue({
      updated: { 'dynamicLoader:{"id":"1"}': { data: { ok: true } } },
      notModified: [],
    });

    const scheduler = createBatchScheduler(fetcher, { delayMs: 4, warnOnWaterfall: true });
    const promise = scheduler.schedule({ loaderId: 'dynamicLoader', args: { id: '1' } });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('dynamicLoader');

    vi.advanceTimersByTime(4);
    await promise;
    warnSpy.mockRestore();
  });

  it('rejects only entries present in response.errors while resolving healthy entries', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      updated: {
        'loaderA:{"id":"1"}': { data: { a: 1 } },
      },
      notModified: [],
      errors: {
        'loaderB:{"id":"2"}': { message: 'Loader B failed' },
      },
    });

    const scheduler = createBatchScheduler(fetcher, { delayMs: 4 });

    const p1 = scheduler.schedule({ loaderId: 'loaderA', args: { id: '1' } });
    const p2 = scheduler.schedule({ loaderId: 'loaderB', args: { id: '2' } });

    const p2Expectation = expect(p2).rejects.toThrow('Loader B failed');

    vi.advanceTimersByTime(4);
    await Promise.resolve();

    expect(await p1).toEqual({ a: 1 });
    await p2Expectation;
  });

  it('splits batches before serialized JSON payload exceeds 64KB', async () => {
    vi.useFakeTimers();
    const fetcher = vi
      .fn()
      .mockImplementation(async (items: Array<{ loaderId: string; args: unknown }>) => {
        const updated: Record<string, { data: unknown }> = {};
        for (const item of items) {
          updated[`${item.loaderId}:${JSON.stringify(item.args)}`] = { data: { ok: true } };
        }
        return { updated, notModified: [], errors: {} };
      });

    const scheduler = createBatchScheduler(fetcher, { delayMs: 4, maxBatchSize: 25 });
    const bigPayload = 'x'.repeat(25_000);

    const p1 = scheduler.schedule({ loaderId: 'bigA', args: { pad: bigPayload } });
    const p2 = scheduler.schedule({ loaderId: 'bigB', args: { pad: bigPayload } });
    const p3 = scheduler.schedule({ loaderId: 'bigC', args: { pad: bigPayload } });

    vi.advanceTimersByTime(4);
    await Promise.all([p1, p2, p3]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
