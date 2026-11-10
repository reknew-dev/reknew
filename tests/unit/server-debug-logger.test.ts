import { describe, expect, it, vi } from 'vitest';
import { createDebugLogger, formatDebugLog } from '../../packages/reknew/src/server/debug-logger';
import type { DebugActionLogEvent, DebugSsrLogEvent } from '../../packages/reknew/src/types';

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
});
