import { describe, expect, it, vi } from 'vitest';
import { createDebugLogger, formatDebugLog } from '../../packages/reknew/src/server/debug-logger';
import type {
  DebugActionLogEvent,
  DebugClientLogEvent,
  DebugSsrLogEvent,
} from '../../packages/reknew/src/types';

describe('Debug logger tree formatter (formatDebugLog)', () => {
  it('formats SSR:STATIC on cache MISS with arguments, duration, ttl, and tags', () => {
    const event: DebugSsrLogEvent = {
      kind: 'ssr',
      mode: 'STATIC',
      path: '/posts/1',
      status: 'MISS',
      durationMs: 14.2,
      ttlSeconds: 300,
      loaders: [
        {
          scope: 'public',
          name: 'postDetailLoader',
          args: { id: '1' },
          status: 'MISS',
          durationMs: 11.4,
          ttlSeconds: 300,
          tags: ['post:1'],
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[SSR:STATIC] /posts/1 | MISS (14.2ms) | ttl: 300s',
      '  └─ loaders :',
      '     └─ [public] postDetailLoader({"id":"1"}) | MISS (11.4ms) | ttl: 300s | tags: [post:1]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats SSR:STATIC on cache HIT with 0.0ms and omits empty arguments', () => {
    const event: DebugSsrLogEvent = {
      kind: 'ssr',
      mode: 'STATIC',
      path: '/posts/1',
      status: 'HIT',
      durationMs: 0.4,
      ttlSeconds: 294,
      loaders: [
        {
          scope: 'public',
          name: 'postDetailLoader',
          args: {},
          status: 'HIT',
          durationMs: 0.0,
          ttlSeconds: 294,
          tags: ['post:1'],
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[SSR:STATIC] /posts/1 | HIT (0.4ms) | ttl: 294s',
      '  └─ loaders :',
      '     └─ [public] postDetailLoader() | HIT (0.0ms) | ttl: 294s | tags: [post:1]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats SSR:STATIC with multiple loaders and partial HIT/MISS statuses', () => {
    const event: DebugSsrLogEvent = {
      kind: 'ssr',
      mode: 'STATIC',
      path: '/',
      status: 'MISS',
      durationMs: 8.1,
      ttlSeconds: 100,
      loaders: [
        {
          scope: 'public',
          name: 'bannerLoader',
          status: 'MISS',
          durationMs: 7.5,
          ttlSeconds: 300,
          tags: ['banners'],
        },
        {
          scope: 'public',
          name: 'productListLoader',
          status: 'HIT',
          durationMs: 0.0,
          ttlSeconds: 100,
          tags: ['products-list'],
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[SSR:STATIC] / | MISS (8.1ms) | ttl: 100s',
      '  └─ loaders :',
      '     ├─ [public] bannerLoader() | MISS (7.5ms) | ttl: 300s | tags: [banners]',
      '     └─ [public] productListLoader() | HIT (0.0ms) | ttl: 100s | tags: [products-list]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats SSR:HYBRID showing shell status, total time, and mixed loaders', () => {
    const event: DebugSsrLogEvent = {
      kind: 'ssr',
      mode: 'HYBRID',
      path: '/',
      shellStatus: 'HIT',
      shellDurationMs: 0.3,
      totalDurationMs: 6.8,
      ttlSeconds: 580,
      loaders: [
        {
          scope: 'public',
          name: 'productListLoader',
          status: 'HIT',
          durationMs: 0.0,
          ttlSeconds: 580,
          tags: ['products-list'],
        },
        {
          scope: 'private',
          name: 'userProfileLoader',
          status: 'MISS',
          durationMs: 6.1,
          tags: ['user-profile'],
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[SSR:HYBRID] / | shell: HIT (0.3ms) | total: 6.8ms | ttl: 580s',
      '  └─ loaders :',
      '     ├─ [public] productListLoader() | HIT (0.0ms) | ttl: 580s | tags: [products-list]',
      '     └─ [private] userProfileLoader() | MISS (6.1ms) | tags: [user-profile]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats SSR:DYNAMIC showing duration and private loader', () => {
    const event: DebugSsrLogEvent = {
      kind: 'ssr',
      mode: 'DYNAMIC',
      path: '/dashboard',
      durationMs: 12.3,
      loaders: [
        {
          scope: 'private',
          name: 'userDashboardLoader',
          status: 'MISS',
          durationMs: 11.8,
          tags: ['user-dashboard'],
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[SSR:DYNAMIC] /dashboard | (12.3ms)',
      '  └─ loaders :',
      '     └─ [private] userDashboardLoader() | MISS (11.8ms) | tags: [user-dashboard]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats Action with invalidate and single-flight loaders', () => {
    const event: DebugActionLogEvent = {
      kind: 'action',
      name: 'addToCartAction',
      args: { productId: 'p2' },
      durationMs: 9.4,
      invalidate: ['cart-items'],
      loaders: [
        {
          scope: 'private',
          name: 'cartLoader',
          status: 'MISS',
          durationMs: 3.2,
          ttlSeconds: 5,
          tags: ['cart-items'],
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[Action] addToCartAction({"productId":"p2"}) | (9.4ms)',
      '  ├─ invalidate : [cart-items]',
      '  └─ loaders    :',
      '     └─ [private] cartLoader() | MISS (3.2ms) | ttl: 5s | tags: [cart-items]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats Action with only invalidate and no loaders', () => {
    const event: DebugActionLogEvent = {
      kind: 'action',
      name: 'clearCartAction',
      durationMs: 5.2,
      invalidate: ['cart-items'],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[Action] clearCartAction() | (5.2ms)',
      '  └─ invalidate : [cart-items]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats Action with no invalidate and no loaders', () => {
    const event: DebugActionLogEvent = {
      kind: 'action',
      name: 'pingAction',
      durationMs: 1.1,
    };

    const output = formatDebugLog(event);
    const expected = '[Action] pingAction() | (1.1ms)';

    expect(output).toBe(expected);
  });

  it('formats Prefetch client log events with viewport and intent trigger labels', () => {
    const viewportEvent: DebugClientLogEvent = {
      kind: 'client',
      type: 'Prefetch',
      trigger: 'viewport',
      path: '/cart',
      durationMs: 3.2,
      chunks: [{ status: 'MISS', names: ['CartPage'], durationMs: 3.0 }],
    };

    expect(formatDebugLog(viewportEvent)).toBe(
      [
        '[Prefetch:viewport] /cart | (3.2ms)',
        '  └─ chunks  :',
        '     └─ MISS : CartPage (3.0ms)',
      ].join('\n'),
    );

    const intentEvent: DebugClientLogEvent = {
      kind: 'client',
      type: 'Prefetch',
      trigger: 'intent',
      path: '/cart',
      durationMs: 4.8,
      loaders: [
        {
          scope: 'private',
          name: 'cartLoader',
          status: 'HIT',
          durationMs: 4.5,
          ttlSeconds: 5,
        },
      ],
    };

    expect(formatDebugLog(intentEvent)).toBe(
      [
        '[Prefetch:intent] /cart | (4.8ms)',
        '  └─ loaders :',
        '     └─ [private] cartLoader() | HIT (4.5ms) | ttl: 5s',
      ].join('\n'),
    );
  });
});

describe('createDebugLogger', () => {
  it('dispatches to print function when enabled', () => {
    const printSpy = vi.fn();
    const logger = createDebugLogger({
      debug: true,
      print: printSpy,
    });

    expect(logger.isEnabled('ssr')).toBe(true);
    expect(logger.isEnabled('action')).toBe(true);

    logger.log({
      kind: 'ssr',
      mode: 'STATIC',
      path: '/about',
      status: 'HIT',
      durationMs: 0.1,
      ttlSeconds: 3600,
    });

    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(printSpy).toHaveBeenCalledWith('[SSR:STATIC] /about | HIT (0.1ms) | ttl: 3600s');
  });

  it('filters out disabled areas based on ReknewDebugOptions', () => {
    const printSpy = vi.fn();
    const logger = createDebugLogger({
      debug: { ssr: false, action: true },
      print: printSpy,
    });

    expect(logger.isEnabled('ssr')).toBe(false);
    expect(logger.isEnabled('action')).toBe(true);

    logger.log({
      kind: 'ssr',
      mode: 'STATIC',
      path: '/about',
      status: 'HIT',
      durationMs: 0.1,
      ttlSeconds: 3600,
    });

    expect(printSpy).not.toHaveBeenCalled();

    logger.log({
      kind: 'action',
      name: 'testAction',
      durationMs: 2.0,
    });

    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(printSpy).toHaveBeenCalledWith('[Action] testAction() | (2.0ms)');
  });

  it('does nothing when debug is false', () => {
    const printSpy = vi.fn();
    const logger = createDebugLogger({
      debug: false,
      print: printSpy,
    });

    expect(logger.isEnabled('ssr')).toBe(false);
    expect(logger.isEnabled('action')).toBe(false);

    logger.log({
      kind: 'action',
      name: 'noopAction',
      durationMs: 1.0,
    });

    expect(printSpy).not.toHaveBeenCalled();
  });

  it('formats Hydrate event with CACHED chunks and CACHED loaders', () => {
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
        {
          scope: 'public',
          name: 'productListLoader',
          status: 'CACHED',
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[Hydrate] / | (3.4ms)',
      '  ├─ chunks  :',
      '  │  └─ CACHED : RootLayout, ProductListPage (0.0ms)',
      '  └─ loaders :',
      '     ├─ [public] bannerLoader() | CACHED',
      '     └─ [public] productListLoader() | CACHED',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats Prefetch event with split HIT and MISS chunks and loader details', () => {
    const event: DebugClientLogEvent = {
      kind: 'client',
      type: 'Prefetch',
      path: '/posts/2',
      durationMs: 8.3,
      chunks: [
        {
          status: 'HIT',
          names: ['RootLayout'],
          durationMs: 0.0,
        },
        {
          status: 'MISS',
          names: ['PostDetailPage'],
          durationMs: 8.1,
        },
      ],
      loaders: [
        {
          scope: 'public',
          name: 'postDetailLoader',
          args: { id: '2' },
          status: 'MISS',
          durationMs: 8.3,
          ttlSeconds: 60,
          tags: ['post:2'],
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[Prefetch] /posts/2 | (8.3ms)',
      '  ├─ chunks  :',
      '  │  ├─ HIT : RootLayout (0.0ms)',
      '  │  └─ MISS : PostDetailPage (8.1ms)',
      '  └─ loaders :',
      '     └─ [public] postDetailLoader({"id":"2"}) | MISS (8.3ms) | ttl: 60s | tags: [post:2]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats CSR navigation event with HIT chunks and loader cache hit', () => {
    const event: DebugClientLogEvent = {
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

    const output = formatDebugLog(event);
    const expected = [
      '[CSR] /posts/2 | (5.4ms)',
      '  ├─ chunks  :',
      '  │  └─ HIT : RootLayout, PostDetailPage (0.0ms)',
      '  └─ loaders :',
      '     └─ [public] postDetailLoader({"id":"2"}) | HIT (0.0ms) | ttl: 59s | tags: [post:2]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats client events with only chunks or only loaders', () => {
    const chunksOnly: DebugClientLogEvent = {
      kind: 'client',
      type: 'Prefetch',
      path: '/about',
      durationMs: 2.1,
      chunks: [
        {
          status: 'MISS',
          names: ['AboutPage'],
          durationMs: 2.1,
        },
      ],
    };

    expect(formatDebugLog(chunksOnly)).toBe(
      ['[Prefetch] /about | (2.1ms)', '  └─ chunks  :', '     └─ MISS : AboutPage (2.1ms)'].join(
        '\n',
      ),
    );

    const loadersOnly: DebugClientLogEvent = {
      kind: 'client',
      type: 'CSR',
      path: '/data',
      durationMs: 1.0,
      loaders: [
        {
          scope: 'public',
          name: 'dataLoader',
          status: 'HIT',
          durationMs: 0.0,
        },
      ],
    };

    expect(formatDebugLog(loadersOnly)).toBe(
      [
        '[CSR] /data | (1.0ms)',
        '  └─ loaders :',
        '     └─ [public] dataLoader() | HIT (0.0ms)',
      ].join('\n'),
    );
  });

  it('filters client telemetry events by type (hydrate, prefetch, csr)', () => {
    const printSpy = vi.fn();
    const logger = createDebugLogger({
      debug: { hydrate: true, prefetch: false, csr: true },
      print: printSpy,
    });

    expect(logger.isEnabled('hydrate')).toBe(true);
    expect(logger.isEnabled('prefetch')).toBe(false);
    expect(logger.isEnabled('csr')).toBe(true);

    logger.log({
      kind: 'client',
      type: 'Prefetch',
      path: '/posts/1',
      durationMs: 5.0,
    });
    expect(printSpy).not.toHaveBeenCalled();

    logger.log({
      kind: 'client',
      type: 'Hydrate',
      path: '/',
      durationMs: 2.0,
    });
    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(printSpy).toHaveBeenCalledWith('[Hydrate] / | (2.0ms)');

    logger.log({
      kind: 'client',
      type: 'CSR',
      path: '/posts/1',
      durationMs: 3.0,
    });
    expect(printSpy).toHaveBeenCalledTimes(2);
    expect(printSpy).toHaveBeenCalledWith('[CSR] /posts/1 | (3.0ms)');
  });

  it('formats SSR loader line with [waterfall: unhoisted] diagnostic when unhoisted is detected', () => {
    const event: DebugSsrLogEvent = {
      kind: 'ssr',
      mode: 'DYNAMIC',
      path: '/posts/123',
      durationMs: 25.5,
      loaders: [
        {
          scope: 'public',
          name: 'postDetailLoader',
          args: { id: '123' },
          status: 'HIT',
          durationMs: 0.1,
          ttlSeconds: 300,
        },
        {
          scope: 'private',
          name: 'relatedArticlesLoader',
          args: { category: 'tech' },
          status: 'MISS',
          durationMs: 15.2,
          waterfall: 'unhoisted',
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[SSR:DYNAMIC] /posts/123 | (25.5ms)',
      '  └─ loaders :',
      '     ├─ [public] postDetailLoader({"id":"123"}) | HIT (0.1ms) | ttl: 300s',
      '     └─ [private] relatedArticlesLoader({"category":"tech"}) | MISS (15.2ms) | [waterfall: unhoisted]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('formats CSR client log event with [waterfall: unhoisted] for unhoisted dynamic client loaders', () => {
    const event: DebugClientLogEvent = {
      kind: 'client',
      type: 'CSR',
      path: '/dashboard',
      durationMs: 8.5,
      chunks: [
        {
          status: 'HIT',
          names: ['page.js'],
          durationMs: 0.0,
        },
      ],
      loaders: [
        {
          scope: 'public',
          name: 'userSessionLoader',
          args: {},
          status: 'HIT',
          durationMs: 0.0,
          ttlSeconds: 120,
        },
        {
          scope: 'private',
          name: 'unhoistedMetricsLoader',
          args: { filter: 'weekly' },
          status: 'MISS',
          durationMs: 18.4,
          waterfall: 'unhoisted',
        },
      ],
    };

    const output = formatDebugLog(event);
    const expected = [
      '[CSR] /dashboard | (8.5ms)',
      '  ├─ chunks  :',
      '  │  └─ HIT : page.js (0.0ms)',
      '  └─ loaders :',
      '     ├─ [public] userSessionLoader() | HIT (0.0ms) | ttl: 120s',
      '     └─ [private] unhoistedMetricsLoader({"filter":"weekly"}) | MISS (18.4ms) | [waterfall: unhoisted]',
    ].join('\n');

    expect(output).toBe(expected);
  });

  it('safely formats primitive non-object args and circular references in args', () => {
    const circular: Record<string, unknown> = { id: 1 };
    circular.self = circular;

    const output = formatDebugLog({
      kind: 'client',
      type: 'CSR',
      path: '/safe',
      durationMs: 2.0,
      chunks: [],
      loaders: [
        {
          scope: 'private',
          name: 'primitiveArgsLoader',
          args: 'raw-string' as unknown as Record<string, unknown>,
          status: 'HIT',
          durationMs: 1.0,
        },
        {
          scope: 'private',
          name: 'circularArgsLoader',
          args: circular,
          status: 'MISS',
          durationMs: 3.0,
        },
      ],
    });

    expect(output).toContain('primitiveArgsLoader("raw-string")');
    expect(output).toContain('circularArgsLoader(');
  });
});
