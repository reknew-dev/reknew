import { beforeEach, describe, expect, it } from 'vitest';
import {
  addToCartAction,
  cartLoader,
  mockUserCart,
} from '../../examples/fsd-ecommerce/src/entities/cart/model/cart.server';
import {
  mockProducts,
  productListLoader,
} from '../../examples/fsd-ecommerce/src/entities/product/model/product.server';
import {
  logoutAction,
  userProfileLoader,
} from '../../examples/fsd-ecommerce/src/entities/user/model/user.server';
import { createBatchScheduler } from '../../packages/reknew/src/runtime/cache/batch-scheduler';
import { createDataCache } from '../../packages/reknew/src/runtime/cache/data-cache';
import { handlePrivateBatch } from '../../packages/reknew/src/server/handlers/private-batch';
import { handlePublicLoader } from '../../packages/reknew/src/server/handlers/public-loader';
import type {
  AnyServerLoader,
  BatchRequestItem,
  BatchResponsePayload,
} from '../../packages/reknew/src/types';

describe('E2E Integration: FSD Ecommerce Architecture & Multi-Tab Sync', () => {
  beforeEach(() => {
    mockUserCart.length = 0;
    mockUserCart.push({
      productId: 'p1',
      name: 'Reknew Mechanical Keyboard',
      price: 149,
      quantity: 1,
    });
  });

  it('Step 1: Public product loader serves data via public loader handler', async () => {
    const url = `http://localhost:3000/_reknew/loader/${encodeURIComponent(productListLoader.id)}?args=${encodeURIComponent(JSON.stringify({}))}`;
    const request = new Request(url);

    const response = await handlePublicLoader(request, {
      loaders: {
        [productListLoader.id]: productListLoader as unknown as AnyServerLoader,
      },
    });

    expect(response.status).toBe(200);
    const json = (await response.json()) as { data: Array<{ id: string; name: string }> };
    expect(json.data).toHaveLength(mockProducts.length);
    expect(json.data[0]?.name).toBe('Reknew Mechanical Keyboard');
  });

  it('Step 2: Private cart and profile loaders aggregate in 4ms batch window into single RPC', async () => {
    const privateLoaders = {
      [cartLoader.id]: cartLoader as unknown as AnyServerLoader,
      [userProfileLoader.id]: userProfileLoader as unknown as AnyServerLoader,
    };

    let rpcCallCount = 0;
    const mockFetcher = async (items: BatchRequestItem[]): Promise<BatchResponsePayload> => {
      rpcCallCount += 1;
      const request = new Request('http://localhost:3000/_reknew/private-batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-reknew-request': '1',
        },
        body: JSON.stringify({ loaders: items }),
      });
      const response = await handlePrivateBatch(request, {
        loaders: privateLoaders,
        userScope: 'u123',
      });
      return (await response.json()) as BatchResponsePayload;
    };

    const scheduler = createBatchScheduler(mockFetcher, { delayMs: 4 });

    const addResult = await addToCartAction({
      productId: 'p2',
      name: 'Ultra-wide Developer Monitor',
      price: 499,
    });
    expect(addResult.ok).toBe(true);
    expect(mockUserCart).toHaveLength(2);

    const [cartResult, profileResult] = await Promise.all([
      scheduler.schedule({ loaderId: cartLoader.id, args: {} }),
      scheduler.schedule({ loaderId: userProfileLoader.id, args: {} }),
    ]);

    expect(rpcCallCount).toBe(1);
    expect(cartResult).toEqual(mockUserCart);
    expect(profileResult).toHaveProperty('isLoggedIn', true);
  });

  it('Step 3: Multi-Tab BroadcastChannel synchronizes user logout and clears private cache', async () => {
    class MockBroadcastChannel {
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      static instances: MockBroadcastChannel[] = [];

      constructor(name: string) {
        this.name = name;
        MockBroadcastChannel.instances.push(this);
      }

      postMessage(data: unknown) {
        for (const ch of MockBroadcastChannel.instances) {
          if (ch !== this && ch.name === this.name) {
            ch.onmessage?.({ data } as MessageEvent);
          }
        }
      }

      close() {
        const idx = MockBroadcastChannel.instances.indexOf(this);
        if (idx !== -1) {
          MockBroadcastChannel.instances.splice(idx, 1);
        }
      }
    }

    const originalBC = globalThis.BroadcastChannel;
    globalThis.BroadcastChannel = MockBroadcastChannel as unknown as typeof BroadcastChannel;

    const tabACache = createDataCache({ userScope: 'u123' });
    const tabBCache = createDataCache({ userScope: 'u123' });

    tabACache.setData(productListLoader, {}, () => mockProducts);
    tabACache.setData(cartLoader, {}, () => mockUserCart);
    tabBCache.setData(productListLoader, {}, () => mockProducts);
    tabBCache.setData(cartLoader, {}, () => mockUserCart);

    const channelA = new MockBroadcastChannel('__reknew_auth__');
    const channelB = new MockBroadcastChannel('__reknew_auth__');

    channelB.onmessage = (ev) => {
      if (ev.data && ev.data.type === 'userScopeChange') {
        tabBCache.setUserScope(ev.data.userScope);
      }
    };

    expect(tabBCache.getData(cartLoader, {})).toBeDefined();

    const logoutResult = await logoutAction({});
    expect(logoutResult.ok).toBe(true);

    tabACache.setUserScope('guest');
    channelA.postMessage({ type: 'userScopeChange', userScope: 'guest' });

    expect(tabACache.getData(cartLoader, {})).toBeUndefined();
    expect(tabACache.getData(productListLoader, {})).toBeDefined();

    expect(tabBCache.getData(cartLoader, {})).toBeUndefined();
    expect(tabBCache.getData(productListLoader, {})).toBeDefined();

    channelA.close();
    channelB.close();
    globalThis.BroadcastChannel = originalBC;
  });
});
