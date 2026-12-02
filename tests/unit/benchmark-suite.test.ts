import { describe, expect, it } from 'vitest';
import {
  formatBenchmarkMarkdown,
  runNavigationBandwidthBenchmark,
  runServerThroughputBenchmark,
} from '../benchmarks/reknew-benchmark';

describe('Reknew quantitative benchmark suite', () => {
  it('measures server SSR throughput and proves STATIC shell cache speedup over uncached SSR', async () => {
    const result = await runServerThroughputBenchmark({ iterations: 20, payloadItems: 100 });

    expect(result.uncachedSsr.avgMs).toBeGreaterThan(0);
    expect(result.reknewStaticShell.avgMs).toBeGreaterThan(0);
    expect(result.reknewStreamingShell.avgMs).toBeGreaterThan(0);
    expect(result.reknewStaticShell.avgMs).toBeLessThan(result.uncachedSsr.avgMs);
    expect(result.reknewStaticShell.speedupVsUncached).toBeGreaterThanOrEqual(1.5);
  });

  it('measures multi-route navigation bandwidth and request savings over uncached baseline', async () => {
    const result = await runNavigationBandwidthBenchmark();

    expect(result.baseline.totalBytes).toBeGreaterThan(0);
    expect(result.reknew.totalBytes).toBeGreaterThan(0);
    expect(result.reknew.totalBytes).toBeLessThan(result.baseline.totalBytes);
    expect(result.byteSavingsPercent).toBeGreaterThanOrEqual(30);
    expect(result.reknew.totalRequests).toBeLessThan(result.baseline.totalRequests);
    expect(result.requestSavingsPercent).toBeGreaterThan(0);
  });

  it('formats server and navigation benchmarks as a Markdown report with required headers', async () => {
    const serverResult = await runServerThroughputBenchmark({ iterations: 5, payloadItems: 20 });
    const navResult = await runNavigationBandwidthBenchmark();
    const md = formatBenchmarkMarkdown(serverResult, navResult);

    expect(md).toContain('STATIC');
    expect(md).toContain('SHELL');
    expect(md).toContain('Byte Savings');
  });
});
