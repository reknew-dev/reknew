import { describe, expect, it, vi } from 'vitest';
import { handleAction } from '../../packages/reknew/src/server/handlers/action-handler';
import {
  createTag,
  invalidate,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';
import { createServerMemoryCache } from '../../packages/reknew/src/server/memory-cache';
import {
  getRequestContext,
  PublicLoaderSecurityError,
} from '../../packages/reknew/src/server/request-context';
import type { Schema } from '../../packages/reknew/src/types';

describe('Action POST handler (POST /_reknew/action/:actionId)', () => {
  const articleTag = createTag((id: string) => `article:${id}`);
  const userTag = createTag((id: string) => `user:${id}`);

  const postSchema: Schema<{ id: string }> = {
    parse: (raw: unknown) => {
      const data = raw as { id: string };
      if (!data || typeof data.id !== 'string') {
        throw new Error('Invalid article id');
      }
      return data;
    },
  };

  let articleLikeCount = 10;
  const articleLoader = serverLoader(
    async ({ id }: { id: string }) => ({
      id,
      likes: articleLikeCount,
    }),
    {
      id: 'articleLoader',
      scope: 'public',
      schema: postSchema,
      cacheTag: ({ id }) => [articleTag(id)],
    },
  );

  const userLoader = serverLoader(
    async ({ id }: { id: string }) => ({
      id,
      name: 'Bob',
    }),
    {
      id: 'userLoader',
      scope: 'public',
      schema: postSchema,
      cacheTag: ({ id }) => [userTag(id)],
    },
  );

  const likeArticleAction = serverAction(
    async ({ id }: { id: string }) => {
      articleLikeCount += 1;
      invalidate(articleTag(id));
      return { success: true, newLikes: articleLikeCount };
    },
    {
      id: 'likeArticleAction',
      schema: postSchema,
    },
  );

  const options = {
    actions: {
      likeArticleAction,
    },
    loaders: {
      articleLoader,
      userLoader,
    },
    buildId: 'build_v1',
    userScope: 'hmac_u1',
  };

  it('rejects request with 403 when X-Reknew-Request header is missing', async () => {
    const req = new Request('https://example.com/_reknew/action/likeArticleAction', {
      method: 'POST',
      headers: {
        Origin: 'https://example.com',
        Host: 'example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: { id: 'a1' } }),
    });

    const res = await handleAction(req, options);
    expect(res.status).toBe(403);
  });

  it('rejects request with 403 when Origin does not match Host', async () => {
    const req = new Request('https://example.com/_reknew/action/likeArticleAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: { id: 'a1' } }),
    });
    req.headers.set('Origin', 'https://evil.com');
    req.headers.set('Host', 'example.com');

    const res = await handleAction(req, options);
    expect(res.status).toBe(403);
  });

  it('returns 404 when action does not exist', async () => {
    const req = new Request('https://example.com/_reknew/action/nonExistent', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: {} }),
    });

    const res = await handleAction(req, options);
    expect(res.status).toBe(404);
  });

  it('rejects when activeLoaders exceeds limit of 10 with 400 Bad Request', async () => {
    const activeLoaders = Array.from({ length: 11 }, (_, i) => ({
      loaderId: 'articleLoader',
      args: { id: `a_${i}` },
    }));

    const req = new Request('https://example.com/_reknew/action/likeArticleAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: { id: 'a1' }, activeLoaders }),
    });

    const res = await handleAction(req, options);
    expect(res.status).toBe(400);
  });

  it('rejects when schema validation fails with 400 Bad Request', async () => {
    const req = new Request('https://example.com/_reknew/action/likeArticleAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: { id: 123 } }),
    });

    const res = await handleAction(req, options);
    expect(res.status).toBe(400);
  });

  it('executes action and performs Single-Flight re-execution of matching active loaders', async () => {
    const memoryCache = createServerMemoryCache();
    await memoryCache.set('articleLoader:{"id":"a1"}', {
      jsonPayload: JSON.stringify({ id: 'a1', likes: 10 }),
      etag: 'W/"old_etag"',
      tags: ['article:a1'],
      createdAt: Date.now(),
      ttlMs: 60000,
    });
    await memoryCache.set('otherCached:{"id":"a1"}', {
      jsonPayload: JSON.stringify({ id: 'a1', old: true }),
      etag: 'W/"old_other"',
      tags: ['article:a1'],
      createdAt: Date.now(),
      ttlMs: 60000,
    });

    const customOptions = {
      ...options,
      memoryCache,
    };

    const req = new Request('https://example.com/_reknew/action/likeArticleAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: { id: 'a1' },
        activeLoaders: [
          { loaderId: 'articleLoader', args: { id: 'a1' } },
          { loaderId: 'userLoader', args: { id: 'u1' } },
        ],
      }),
    });

    const res = await handleAction(req, customOptions);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');

    const json = await res.json();
    expect(json.userScope).toBe('hmac_u1');
    expect(json.actionResult).toEqual({ success: true, newLikes: 11 });
    expect(json.invalidatedTags).toEqual(['article:a1']);

    expect(json.updatedLoaders['articleLoader:{"id":"a1"}']).toBeDefined();
    expect(json.updatedLoaders['articleLoader:{"id":"a1"}'].data).toEqual({
      id: 'a1',
      likes: 11,
    });
    expect(json.updatedLoaders['userLoader:{"id":"u1"}']).toBeUndefined();

    expect(await memoryCache.get('otherCached:{"id":"a1"}')).toBeNull();
    const refreshedMem = await memoryCache.get('articleLoader:{"id":"a1"}');
    expect(refreshedMem).not.toBeNull();
    expect(JSON.parse(refreshedMem?.jsonPayload ?? '{}').data).toEqual({
      id: 'a1',
      likes: 11,
    });
  });

  it('attaches X-Reload-Required: true header when buildId mismatches', async () => {
    const req = new Request(
      'https://example.com/_reknew/action/likeArticleAction?v=outdated_build',
      {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: { id: 'a1' } }),
      },
    );

    const res = await handleAction(req, options);
    expect(res.headers.get('x-reload-required')).toBe('true');
  });

  it('generates a signed rev token when tags are invalidated and secrets are configured', async () => {
    const secrets: [string, ...string[]] = ['action-test-secret-key-32-chars!'];
    const req = new Request('https://example.com/_reknew/action/likeArticleAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: { id: 'a1' } }),
    });

    const res = await handleAction(req, {
      ...options,
      secrets,
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.rev).toBeDefined();
    expect(typeof json.rev).toBe('string');
    expect(json.invalidatedTags).toContain('article:a1');
  });

  it('omits rev token when no secrets are configured', async () => {
    const req = new Request('https://example.com/_reknew/action/likeArticleAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: { id: 'a1' } }),
    });

    const res = await handleAction(req, options);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.rev).toBeUndefined();
  });

  it('re-executes zero-arg loaders matching invalidatedTags even when absent from activeLoaders and attaches scope/TTL metadata', async () => {
    const cartTag = createTag(() => 'user-cart');
    const cartItems: Array<{ productId: string; quantity: number }> = [];
    let cartExecCount = 0;

    const cartLoader = serverLoader(
      async () => {
        cartExecCount += 1;
        return [...cartItems];
      },
      {
        id: 'cartLoader',
        scope: 'private',
        staleTime: 5_000,
        cacheTag: () => [cartTag()],
      },
    );

    const addToCartAction = serverAction(
      async ({ productId }: { productId: string }) => {
        cartItems.push({ productId, quantity: 1 });
        invalidate(cartTag());
        return { ok: true };
      },
      {
        id: 'addToCartAction',
      },
    );

    const loggedEvents: Array<{ loaders?: Array<{ name: string }> }> = [];
    const req = new Request('https://example.com/_reknew/action/addToCartAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: { productId: 'p1' },
        activeLoaders: [],
      }),
    });

    const res = await handleAction(req, {
      actions: { addToCartAction },
      loaders: { cartLoader, articleLoader },
      userScope: 'hmac_u1',
      onLog: (ev) => {
        if (ev.kind === 'action') {
          loggedEvents.push(ev);
        }
      },
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(cartExecCount).toBe(1);
    expect(json.updatedLoaders['cartLoader:{}']).toBeDefined();
    expect(json.updatedLoaders['cartLoader:{}'].data).toEqual([{ productId: 'p1', quantity: 1 }]);
    expect(json.updatedLoaders['cartLoader:{}'].scope).toBe('private');
    expect(json.updatedLoaders['cartLoader:{}'].staleTime).toBe(5_000);
    expect(json.updatedLoaders['cartLoader:{}'].tags).toEqual(['user-cart']);
    expect(loggedEvents[0]?.loaders?.map((l) => l.name)).toContain('cartLoader');
  });

  it('does not duplicate execution when a zero-arg matching loader is already listed in activeLoaders', async () => {
    const cartTag = createTag(() => 'user-cart');
    let cartExecCount = 0;

    const cartLoader = serverLoader(
      async () => {
        cartExecCount += 1;
        return [{ productId: 'p1', quantity: 2 }];
      },
      {
        id: 'cartLoader',
        scope: 'private',
        staleTime: 5_000,
        cacheTag: () => [cartTag()],
      },
    );

    const addToCartAction = serverAction(
      async () => {
        invalidate(cartTag());
        return { ok: true };
      },
      {
        id: 'addToCartAction',
      },
    );

    const req = new Request('https://example.com/_reknew/action/addToCartAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [{ loaderId: 'cartLoader', args: {} }],
      }),
    });

    const res = await handleAction(req, {
      actions: { addToCartAction },
      loaders: { cartLoader },
      userScope: 'hmac_u1',
    });

    expect(res.status).toBe(200);
    expect(cartExecCount).toBe(1);
  });

  it('converts loader TTL from milliseconds to seconds in action debug telemetry and runs public loaders under public scope', async () => {
    const pubTag = createTag(() => 'pub-list');
    const privTag = createTag(() => 'priv-cart');

    let observedPubScope: string | undefined;
    let observedPrivScope: string | undefined;

    const pubListLoader = serverLoader(
      async () => {
        observedPubScope = getRequestContext()?.currentScope;
        return [{ id: 'p1' }];
      },
      {
        id: 'pubListLoader',
        scope: 'public',
        serverStaleTime: 600_000,
        staleTime: 60_000,
        cacheTag: () => [pubTag()],
      },
    );

    const privCartLoader = serverLoader(
      async () => {
        observedPrivScope = getRequestContext()?.currentScope;
        return [{ id: 'c1' }];
      },
      {
        id: 'privCartLoader',
        scope: 'private',
        staleTime: 5_000,
        cacheTag: () => [privTag()],
      },
    );

    const mutateBothAction = serverAction(
      async () => {
        invalidate(pubTag());
        invalidate(privTag());
        return { ok: true };
      },
      { id: 'mutateBothAction' },
    );

    const loggedEvents: Array<{
      loaders?: Array<{ name: string; ttlSeconds?: number; scope: string }>;
    }> = [];

    const req = new Request('https://example.com/_reknew/action/mutateBothAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [
          { loaderId: 'pubListLoader', args: {} },
          { loaderId: 'privCartLoader', args: {} },
        ],
      }),
    });

    const res = await handleAction(req, {
      actions: { mutateBothAction },
      loaders: { pubListLoader, privCartLoader },
      onLog: (ev) => {
        if (ev.kind === 'action') {
          loggedEvents.push(ev);
        }
      },
    });

    expect(res.status).toBe(200);
    expect(observedPubScope).toBe('public');
    expect(observedPrivScope).toBe('private');
    const pubLog = loggedEvents[0]?.loaders?.find((l) => l.name === 'pubListLoader');
    const privLog = loggedEvents[0]?.loaders?.find((l) => l.name === 'privCartLoader');
    expect(pubLog?.scope).toBe('public');
    expect(privLog?.scope).toBe('private');
    expect(pubLog?.ttlSeconds).toBe(600);
    expect(privLog?.ttlSeconds).toBe(5);
  });

  it('enforces public scope security guard and isolates security errors without aborting the committed action', async () => {
    const sharedTag = createTag(() => 'shared-resource');
    const memoryCache = createServerMemoryCache();
    let sessionGuardError: unknown;
    let cookieGuardError: unknown;

    const leakingSessionPublicLoader = serverLoader(
      async () => {
        try {
          getRequestContext()?.getSessionUser();
        } catch (err) {
          sessionGuardError = err;
          throw err;
        }
        return { leaked: true };
      },
      {
        id: 'leakingSessionPublicLoader',
        scope: 'public',
        cacheTag: () => [sharedTag()],
      },
    );

    const leakingCookiePublicLoader = serverLoader(
      async () => {
        try {
          getRequestContext()?.getCookies();
        } catch (err) {
          cookieGuardError = err;
          throw err;
        }
        return { leaked: true };
      },
      {
        id: 'leakingCookiePublicLoader',
        scope: 'public',
        cacheTag: () => [sharedTag()],
      },
    );

    const healthyPrivateLoader = serverLoader(
      async () => {
        const user = getRequestContext()?.getSessionUser<{ id: string }>();
        return { userId: user?.id };
      },
      {
        id: 'healthyPrivateLoader',
        scope: 'private',
        cacheTag: () => [sharedTag()],
      },
    );

    const commitAction = serverAction(
      async () => {
        invalidate(sharedTag());
        return { committed: true };
      },
      { id: 'commitAction' },
    );

    const req = new Request('https://example.com/_reknew/action/commitAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [
          { loaderId: 'leakingSessionPublicLoader', args: {} },
          { loaderId: 'leakingCookiePublicLoader', args: {} },
          { loaderId: 'healthyPrivateLoader', args: {} },
        ],
      }),
    });

    const res = await handleAction(req, {
      actions: { commitAction },
      loaders: {
        leakingSessionPublicLoader,
        leakingCookiePublicLoader,
        healthyPrivateLoader,
      },
      memoryCache,
      contextInit: {
        sessionUser: { id: 'u_secret' },
        cookies: { sid: 'cookie_secret' },
      },
    });

    expect(res.status).toBe(200);
    expect(sessionGuardError).toBeInstanceOf(PublicLoaderSecurityError);
    expect(cookieGuardError).toBeInstanceOf(PublicLoaderSecurityError);
    expect(memoryCache.getEntryCount()).toBe(0);

    const json = await res.json();
    expect(json.actionResult).toEqual({ committed: true });
    expect(json.invalidatedTags).toEqual(['shared-resource']);
    expect(json.updatedLoaders['leakingSessionPublicLoader:{}']).toBeUndefined();
    expect(json.updatedLoaders['leakingCookiePublicLoader:{}']).toBeUndefined();
    expect(json.updatedLoaders['healthyPrivateLoader:{}']?.data).toEqual({ userId: 'u_secret' });
  });

  it('reports default 300s serverStaleTime in public loader telemetry and skips memoryCache writes when serverStaleTime <= 0', async () => {
    const ttlTag = createTag(() => 'ttl-sync');
    const memoryCache = createServerMemoryCache();

    const defaultPublicLoader = serverLoader(async () => ({ items: [1] }), {
      id: 'defaultPublicLoader',
      scope: 'public',
      staleTime: 10_000,
      cacheTag: () => [ttlTag()],
    });

    const noCachePublicLoader = serverLoader(async () => ({ items: [2] }), {
      id: 'noCachePublicLoader',
      scope: 'public',
      serverStaleTime: 0,
      staleTime: 10_000,
      cacheTag: () => [ttlTag()],
    });

    const refreshAction = serverAction(
      async () => {
        invalidate(ttlTag());
        return { ok: true };
      },
      { id: 'refreshAction' },
    );

    const loggedEvents: Array<{
      loaders?: Array<{ name: string; ttlSeconds?: number; scope: string }>;
    }> = [];

    const req = new Request('https://example.com/_reknew/action/refreshAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [
          { loaderId: 'defaultPublicLoader', args: {} },
          { loaderId: 'noCachePublicLoader', args: {} },
        ],
      }),
    });

    const res = await handleAction(req, {
      actions: { refreshAction },
      loaders: { defaultPublicLoader, noCachePublicLoader },
      memoryCache,
      onLog: (ev) => {
        if (ev.kind === 'action') {
          loggedEvents.push(ev);
        }
      },
    });

    expect(res.status).toBe(200);
    const defaultLog = loggedEvents[0]?.loaders?.find((l) => l.name === 'defaultPublicLoader');
    const noCacheLog = loggedEvents[0]?.loaders?.find((l) => l.name === 'noCachePublicLoader');
    expect(defaultLog?.ttlSeconds).toBe(300);
    expect(noCacheLog?.ttlSeconds).toBe(0);
    expect(await memoryCache.get('defaultPublicLoader:{}')).not.toBeNull();
    expect(await memoryCache.get('noCachePublicLoader:{}')).toBeNull();
    expect(memoryCache.getEntryCount()).toBe(1);
  });

  it('executes matched loaders concurrently and isolates individual loader failures', async () => {
    const syncTag = createTag(() => 'parallel-sync');
    let resolveA!: () => void;
    let resolveB!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      resolveA = resolve;
    });
    const bStarted = new Promise<void>((resolve) => {
      resolveB = resolve;
    });

    const awaitWithTimeout = (promise: Promise<void>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        promise,
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Sequential execution timeout')), 150);
        }),
      ]).finally(() => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      });
    };

    const parallelLoaderA = serverLoader(
      async () => {
        resolveA();
        await awaitWithTimeout(bStarted);
        return { part: 'A' };
      },
      {
        id: 'parallelLoaderA',
        scope: 'private',
        cacheTag: () => [syncTag()],
      },
    );

    const parallelLoaderB = serverLoader(
      async () => {
        resolveB();
        await awaitWithTimeout(aStarted);
        return { part: 'B' };
      },
      {
        id: 'parallelLoaderB',
        scope: 'private',
        cacheTag: () => [syncTag()],
      },
    );

    const failingLoader = serverLoader(
      async () => {
        throw new Error('DB connection lost');
      },
      {
        id: 'failingLoader',
        scope: 'private',
        cacheTag: () => [syncTag()],
      },
    );

    const syncAction = serverAction(
      async () => {
        invalidate(syncTag());
        return { saved: true };
      },
      { id: 'syncAction' },
    );

    const req = new Request('https://example.com/_reknew/action/syncAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [
          { loaderId: 'parallelLoaderA', args: {} },
          { loaderId: 'parallelLoaderB', args: {} },
          { loaderId: 'failingLoader', args: {} },
        ],
      }),
    });

    const res = await handleAction(req, {
      actions: { syncAction },
      loaders: { parallelLoaderA, parallelLoaderB, failingLoader },
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.actionResult).toEqual({ saved: true });
    expect(json.invalidatedTags).toEqual(['parallel-sync']);
    expect(json.updatedLoaders['parallelLoaderA:{}']?.data).toEqual({ part: 'A' });
    expect(json.updatedLoaders['parallelLoaderB:{}']?.data).toEqual({ part: 'B' });
    expect(json.updatedLoaders['failingLoader:{}']).toBeUndefined();
  });

  it('skips schema-less parameterized loaders during zero-arg auto-refetch while allowing defaulted or schema-backed defaults', async () => {
    const listTag = createTag(() => 'items:list');
    const itemTag = createTag((id: string) => `items:${id}`);

    let requiredParamExecCount = 0;
    const itemDetailLoader = serverLoader(
      async ({ id }: { id: string }) => {
        requiredParamExecCount += 1;
        return { id };
      },
      {
        id: 'itemDetailLoader',
        scope: 'public',
        cacheTag: ({ id }: { id: string }) => [listTag(), itemTag(id)],
      },
    );

    let defaultedParamExecCount = 0;
    const defaultedListLoader = serverLoader(
      async (args: { limit?: number } = {}) => {
        defaultedParamExecCount += 1;
        return { limit: args.limit ?? 10 };
      },
      {
        id: 'defaultedListLoader',
        scope: 'public',
        cacheTag: () => [listTag()],
      },
    );

    let schemaDefaultExecCount = 0;
    const filterSchema: Schema<{ filter: string }> = {
      parse: (raw: unknown) => {
        const obj = raw as { filter?: unknown };
        if (obj && typeof obj === 'object' && typeof obj.filter === 'string') {
          return { filter: obj.filter };
        }
        if (obj && typeof obj === 'object' && obj.filter === undefined) {
          return { filter: 'all' };
        }
        throw new Error('Invalid filter');
      },
    };
    const filteredListLoader = serverLoader(
      async ({ filter }: { filter: string }) => {
        schemaDefaultExecCount += 1;
        return { filter };
      },
      {
        id: 'filteredListLoader',
        scope: 'public',
        schema: filterSchema,
        cacheTag: () => [listTag()],
      },
    );

    let strictSchemaExecCount = 0;
    const strictDetailLoader = serverLoader(
      async ({ id }: { id: string }) => {
        strictSchemaExecCount += 1;
        return { id };
      },
      {
        id: 'strictDetailLoader',
        scope: 'public',
        schema: postSchema,
        cacheTag: () => [listTag()],
      },
    );

    const createItemAction = serverAction(
      async () => {
        invalidate(listTag());
        return { created: true };
      },
      { id: 'createItemAction' },
    );

    const req = new Request('https://example.com/_reknew/action/createItemAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [],
      }),
    });

    const res = await handleAction(req, {
      actions: { createItemAction },
      loaders: {
        itemDetailLoader,
        defaultedListLoader,
        filteredListLoader,
        strictDetailLoader,
      },
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(requiredParamExecCount).toBe(0);
    expect(json.updatedLoaders['itemDetailLoader:{}']).toBeUndefined();

    expect(defaultedParamExecCount).toBe(1);
    expect(json.updatedLoaders['defaultedListLoader:{}']?.data).toEqual({ limit: 10 });

    expect(schemaDefaultExecCount).toBe(1);
    expect(json.updatedLoaders['filteredListLoader:{"filter":"all"}']?.data).toEqual({
      filter: 'all',
    });

    expect(strictSchemaExecCount).toBe(0);
  });

  it('uses a fresh post-mutation RequestContext for private loader refetching when the action read the loader prior to mutation', async () => {
    const cartTag = createTag(() => 'cart-state');
    let dbCount = 1;

    const cartLoader = serverLoader(
      async () => {
        return { count: dbCount };
      },
      {
        id: 'cartStateLoader',
        scope: 'private',
        cacheTag: () => [cartTag()],
      },
    );

    const addItemAction = serverAction(
      async () => {
        const before = await cartLoader({});
        expect(before.count).toBe(1);
        dbCount = 2;
        invalidate(cartTag());
        return { previous: before.count, next: dbCount };
      },
      { id: 'addItemAction' },
    );

    const req = new Request('https://example.com/_reknew/action/addItemAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [{ loaderId: 'cartStateLoader', args: {} }],
      }),
    });

    const res = await handleAction(req, {
      actions: { addItemAction },
      loaders: { cartStateLoader: cartLoader },
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.actionResult).toEqual({ previous: 1, next: 2 });
    expect(json.updatedLoaders['cartStateLoader:{}']?.data).toEqual({ count: 2 });
  });

  it('skips memoryCache and updatedLoaders writes when a refetched public loader returns a Control Envelope', async () => {
    const { notFound } = await import('../../packages/reknew/src/server/loader-action');
    const postTag = createTag((id: string) => `post-del:${id}`);
    const memoryCache = createServerMemoryCache();
    let deleted = false;

    const postDetailLoader = serverLoader(
      async () => {
        if (deleted) {
          return notFound();
        }
        return { id: '42', title: 'Alive' };
      },
      {
        id: 'postDetailControlLoader',
        scope: 'public',
        cacheTag: () => [postTag('42')],
      },
    );

    const deletePostAction = serverAction(
      async () => {
        deleted = true;
        invalidate(postTag('42'));
        return { deleted: true };
      },
      { id: 'deletePostControlAction' },
    );

    const req = new Request('https://example.com/_reknew/action/deletePostControlAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        args: {},
        activeLoaders: [{ loaderId: 'postDetailControlLoader', args: {} }],
      }),
    });

    const res = await handleAction(req, {
      actions: { deletePostControlAction: deletePostAction },
      loaders: { postDetailControlLoader: postDetailLoader },
      memoryCache,
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.actionResult).toEqual({ deleted: true });
    expect(json.updatedLoaders['postDetailControlLoader:{}']).toBeUndefined();
    expect(await memoryCache.get('postDetailControlLoader:{}')).toBeNull();
  });

  it('returns 400 Bad Request for null or non-object payloads and non-array activeLoaders', async () => {
    const noopAction = serverAction(async () => ({ ok: true }), { id: 'noopValidationAction' });

    const nullRes = await handleAction(
      new Request('https://example.com/_reknew/action/noopValidationAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: 'null',
      }),
      { actions: { noopValidationAction: noopAction } },
    );
    expect(nullRes.status).toBe(400);

    const invalidLoadersRes = await handleAction(
      new Request('https://example.com/_reknew/action/noopValidationAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {}, activeLoaders: 'invalid' }),
      }),
      { actions: { noopValidationAction: noopAction } },
    );
    expect(invalidLoadersRes.status).toBe(400);
  });

  it('returns 400 on malformed URI encoding in action route', async () => {
    const noopAction = serverAction(async () => ({ ok: true }), { id: 'malformedUriAction' });
    const res = await handleAction(
      new Request('https://example.com/_reknew/action/%E0%A4%A', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {} }),
      }),
      { actions: { malformedUriAction: noopAction } },
    );
    expect(res.status).toBe(400);
  });

  it('validates activeLoaders elements before executing action mutation', async () => {
    let executed = false;
    const mutatingAction = serverAction(
      async () => {
        executed = true;
        return { ok: true };
      },
      { id: 'preValidateAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/preValidateAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {}, activeLoaders: [null] }),
      }),
      { actions: { preValidateAction: mutatingAction } },
    );
    expect(res.status).toBe(400);
    expect(executed).toBe(false);
  });

  it('keys updatedLoaders by raw client args when loader schema applies defaults', async () => {
    const tag = createTag((id: string) => `item:${id}`);
    const itemLoader = serverLoader(
      async (args: { id: string; limit?: number }) => ({ id: args.id, limit: args.limit ?? 10 }),
      {
        id: 'rawArgsKeyLoader',
        scope: 'private',
        schema: {
          parse(input: unknown) {
            const obj = input as { id: string; limit?: number };
            return { id: obj.id, limit: obj.limit ?? 20 };
          },
        },
        cacheTag: (args) => [tag(args.id)],
      },
    );
    const updateItem = serverAction(
      async () => {
        invalidate(tag('1'));
        return { updated: true };
      },
      { id: 'rawArgsUpdateAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/rawArgsUpdateAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          args: {},
          activeLoaders: [{ loaderId: 'rawArgsKeyLoader', args: { id: '1' } }],
        }),
      }),
      {
        actions: { rawArgsUpdateAction: updateItem },
        loaders: { rawArgsKeyLoader: itemLoader },
      },
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.updatedLoaders['rawArgsKeyLoader:{"id":"1"}']).toBeDefined();
    expect(json.updatedLoaders['rawArgsKeyLoader:{"id":"1"}']?.data).toEqual({
      id: '1',
      limit: 20,
    });
  });

  it('throws when actionResult is not JSON-serializable in non-production mode', async () => {
    const badAction = serverAction(async () => ({ fn: () => 'nope' }), {
      id: 'nonSerializableAction',
    });

    await expect(
      handleAction(
        new Request('https://example.com/_reknew/action/nonSerializableAction', {
          method: 'POST',
          headers: {
            'X-Reknew-Request': '1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ args: {} }),
        }),
        { actions: { nonSerializableAction: badAction } },
      ),
    ).rejects.toThrow(/fn/);
  });

  it('evaluates loader.options.cacheTag in invalidate(loader, args) and invalidates memoryCache and activeLoaders', async () => {
    const memoryCache = createServerMemoryCache();
    let count = 0;
    const postTag = createTag((id: string) => `post:${id}`);
    const postLoader = serverLoader(
      async (args: { postId: string }) => {
        count += 1;
        return { postId: args.postId, version: count };
      },
      {
        id: 'postDetailLoader',
        scope: 'public',
        cacheTag: (args: { postId: string }) => [postTag(args.postId)],
      },
    );

    await memoryCache.set('postDetailLoader:{"postId":"1"}', {
      jsonPayload: JSON.stringify({
        data: { postId: '1', version: 0 },
        etag: 'W/"v0"',
        tags: ['post:1'],
        serverStaleTime: 300_000,
      }),
      etag: 'W/"v0"',
      tags: ['post:1'],
      createdAt: Date.now(),
      ttlMs: 300_000,
    });

    const updatePost = serverAction(
      async () => {
        invalidate(postLoader, { postId: '1' });
        return { ok: true };
      },
      { id: 'updatePostByLoader' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/updatePostByLoader', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          args: {},
          activeLoaders: [{ loaderId: 'postDetailLoader', args: { postId: '1' } }],
        }),
      }),
      {
        actions: { updatePostByLoader: updatePost },
        loaders: { postDetailLoader: postLoader },
        memoryCache,
      },
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.invalidatedTags).toContain('post:1');
    expect(json.updatedLoaders['postDetailLoader:{"postId":"1"}']?.data).toEqual({
      postId: '1',
      version: 1,
    });
  });

  it('stores action-handler re-executed public loader under validated args key in memoryCache for public-loader HIT', async () => {
    const { handlePublicLoader } = await import(
      '../../packages/reknew/src/server/handlers/public-loader'
    );
    const memoryCache = createServerMemoryCache();
    let execCount = 0;

    const schemaWithDefault = {
      parse: (raw: unknown) => {
        const obj = (raw ?? {}) as { id?: string; page?: number };
        if (!obj.id) {
          throw new Error('id is required');
        }
        return { id: obj.id, page: obj.page ?? 1 };
      },
    };

    const pagedTag = createTag((id: string) => `paged:${id}`);
    const pagedLoader = serverLoader(
      async (args: { id: string; page: number }) => {
        execCount += 1;
        return { id: args.id, page: args.page, execCount };
      },
      {
        id: 'pagedPublicLoader',
        scope: 'public',
        schema: schemaWithDefault,
        cacheTag: (args: { id: string }) => [pagedTag(args.id)],
      },
    );

    const refreshPaged = serverAction(
      async () => {
        invalidate('paged:1');
        return { ok: true };
      },
      { id: 'refreshPagedAction' },
    );

    const actionRes = await handleAction(
      new Request('https://example.com/_reknew/action/refreshPagedAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          args: {},
          activeLoaders: [{ loaderId: 'pagedPublicLoader', args: { id: '1' } }],
        }),
      }),
      {
        actions: { refreshPagedAction: refreshPaged },
        loaders: { pagedPublicLoader: pagedLoader },
        memoryCache,
      },
    );
    expect(actionRes.status).toBe(200);
    const actionJson = await actionRes.json();
    expect(actionJson.updatedLoaders['pagedPublicLoader:{"id":"1"}']?.data).toEqual({
      id: '1',
      page: 1,
      execCount: 1,
    });

    const pubRes = await handlePublicLoader(
      new Request(
        `https://example.com/_reknew/loader/pagedPublicLoader?args=${encodeURIComponent(JSON.stringify({ id: '1' }))}`,
      ),
      {
        loaders: { pagedPublicLoader: pagedLoader },
        memoryCache,
      },
    );
    expect(pubRes.status).toBe(200);
    expect(execCount).toBe(1);
    expect((await pubRes.json()).data).toEqual({ id: '1', page: 1, execCount: 1 });
  });

  it('does not call memoryCache.delete on colon-containing tag strings when invalidate(tag) is called', async () => {
    const memoryCache = createServerMemoryCache();
    const deleteSpy = vi.spyOn(memoryCache, 'delete');
    const invalidateTagsSpy = vi.spyOn(memoryCache, 'invalidateTags');

    const tagOnlyAction = serverAction(
      async () => {
        invalidate('post:1');
        return { ok: true };
      },
      { id: 'tagOnlyColonAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/tagOnlyColonAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {} }),
      }),
      {
        actions: { tagOnlyColonAction: tagOnlyAction },
        memoryCache,
      },
    );

    expect(res.status).toBe(200);
    expect(invalidateTagsSpy).toHaveBeenCalledWith(['post:1']);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('executes a schema-defaulted loader only once when activeLoaders passes raw empty object', async () => {
    let runCount = 0;
    const defaultTag = createTag(() => 'default-list');
    const defaultedLoader = serverLoader(
      async (args: { page: number }) => {
        runCount += 1;
        return { page: args.page, runCount };
      },
      {
        id: 'defaultedSingleRunLoader',
        scope: 'public',
        schema: {
          parse: (raw: unknown) => {
            const obj = (raw ?? {}) as { page?: number };
            return { page: obj.page ?? 1 };
          },
        },
        cacheTag: () => [defaultTag()],
      },
    );

    const triggerAction = serverAction(
      async () => {
        invalidate('default-list');
        return { ok: true };
      },
      { id: 'triggerDefaultedAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/triggerDefaultedAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          args: {},
          activeLoaders: [{ loaderId: 'defaultedSingleRunLoader', args: {} }],
        }),
      }),
      {
        actions: { triggerDefaultedAction: triggerAction },
        loaders: { defaultedSingleRunLoader: defaultedLoader },
      },
    );

    expect(res.status).toBe(200);
    expect(runCount).toBe(1);
  });

  it('deletes schema-validated cache key from memoryCache when invalidate(loader, args) is called without cacheTag', async () => {
    const memoryCache = createServerMemoryCache();
    const deleteSpy = vi.spyOn(memoryCache, 'delete');

    const noTagLoader = serverLoader(
      async (args: { id: string; page: number }) => ({ id: args.id, page: args.page }),
      {
        id: 'noTagDefaultedLoader',
        scope: 'public',
        schema: {
          parse: (raw: unknown) => {
            const obj = (raw ?? {}) as { id?: string; page?: number };
            if (!obj.id) {
              throw new Error('id required');
            }
            return { id: obj.id, page: obj.page ?? 1 };
          },
        },
      },
    );

    const validatedKey = 'noTagDefaultedLoader:{"id":"1","page":1}';
    await memoryCache.set(validatedKey, {
      jsonPayload: JSON.stringify({ data: { id: '1', page: 1 }, etag: 'W/"1"' }),
      etag: 'W/"1"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    const invalidateByLoader = serverAction(
      async () => {
        invalidate(noTagLoader, { id: '1' });
        return { ok: true };
      },
      { id: 'invalidateNoTagAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/invalidateNoTagAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {} }),
      }),
      {
        actions: { invalidateNoTagAction: invalidateByLoader },
        loaders: { noTagDefaultedLoader: noTagLoader },
        memoryCache,
      },
    );

    expect(res.status).toBe(200);
    expect(deleteSpy).toHaveBeenCalledWith('noTagDefaultedLoader:{"id":"1"}');
    expect(deleteSpy).toHaveBeenCalledWith(validatedKey);
    expect(await memoryCache.get(validatedKey)).toBeNull();
  });

  it('returns 413 Payload Too Large when request body exceeds maxBodyBytes', async () => {
    const simpleAction = serverAction(async (args: { text: string }) => ({ ok: args.text }), {
      id: 'boundedAction',
    });

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/boundedAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: { text: 'x'.repeat(200) } }),
      }),
      {
        actions: { boundedAction: simpleAction },
        maxBodyBytes: 128,
      },
    );

    expect(res.status).toBe(413);
  });

  it('deletes prefix entries from memoryCache and includes invalidatedKeys when bare loader is invalidated', async () => {
    const memoryCache = createServerMemoryCache();
    const bareLoader = serverLoader(async ({ id }: { id: string }) => ({ id, v: 2 }), {
      id: 'barePrefixLoader',
      scope: 'public',
      serverStaleTime: 60_000,
    });

    await memoryCache.set('barePrefixLoader:{"id":"1"}', {
      jsonPayload: JSON.stringify({ data: { id: '1', v: 1 }, etag: 'W/"1"', tags: [] }),
      etag: 'W/"1"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });
    await memoryCache.set('barePrefixLoader:{"id":"2"}', {
      jsonPayload: JSON.stringify({ data: { id: '2', v: 1 }, etag: 'W/"2"', tags: [] }),
      etag: 'W/"2"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    const act = serverAction(
      async () => {
        invalidate(bareLoader);
        return { done: true };
      },
      { id: 'invalidateBareLoaderAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/invalidateBareLoaderAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {} }),
      }),
      {
        actions: { invalidateBareLoaderAction: act },
        loaders: { barePrefixLoader: bareLoader },
        memoryCache,
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { invalidatedKeys?: string[] };
    expect(body.invalidatedKeys).toEqual(['barePrefixLoader']);
    expect(await memoryCache.get('barePrefixLoader:{"id":"1"}')).toBeNull();
    expect(await memoryCache.get('barePrefixLoader:{"id":"2"}')).toBeNull();
  });

  it('uses resolvePostActionContext for post-action loader refetches, rev token, and userScope', async () => {
    const profileTag = createTag(() => 'profile:me');
    const profileLoader = serverLoader(
      async () => ({
        user: getRequestContext()?.getSessionUser<string>() ?? 'anonymous',
      }),
      {
        id: 'postCtxProfileLoader',
        scope: 'private',
        cacheTag: () => [profileTag()],
      },
    );

    const loginAction = serverAction(
      async () => {
        invalidate(profileTag());
        return { loggedIn: true };
      },
      { id: 'loginPostCtxAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/loginPostCtxAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          args: {},
          activeLoaders: [{ loaderId: 'postCtxProfileLoader', args: {} }],
        }),
      }),
      {
        actions: { loginPostCtxAction: loginAction },
        loaders: { postCtxProfileLoader: profileLoader },
        userScope: 'guest',
        contextInit: { sessionUser: 'anonymous' },
        secrets: ['post-ctx-secret'],
        resolvePostActionContext: async () => ({
          userScope: 'hmac_new',
          contextInit: { sessionUser: 'alice' },
        }),
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      userScope?: string;
      updatedLoaders?: Record<string, { data: { user: string } }>;
      rev?: string;
    };
    expect(body.userScope).toBe('hmac_new');
    expect(body.updatedLoaders?.['postCtxProfileLoader:{}']?.data).toEqual({ user: 'alice' });
    expect(body.rev).toBeTruthy();
  });

  it('refetches zero-argument loader without cacheTag when invalidated by bare loader reference and activeLoaders is empty', async () => {
    let count = 1;
    const taglessZeroArgLoader = serverLoader(async () => ({ count }), {
      id: 'taglessZeroArgLoader',
      scope: 'private',
    });
    const incrementAction = serverAction(
      async () => {
        count += 1;
        invalidate(taglessZeroArgLoader);
        return { ok: true };
      },
      { id: 'taglessInvalidateAction' },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/taglessInvalidateAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {}, activeLoaders: [] }),
      }),
      {
        actions: { taglessInvalidateAction: incrementAction },
        loaders: { taglessZeroArgLoader },
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      updatedLoaders?: Record<string, { data: { count: number } }>;
    };
    expect(body.updatedLoaders?.['taglessZeroArgLoader:{}']?.data).toEqual({ count: 2 });
  });

  it('invokes transforming schema.parse exactly once for serverAction and matched loader re-execution', async () => {
    let actionParseCount = 0;
    let loaderParseCount = 0;

    const actionTransformSchema = {
      parse: (raw: unknown): { id: number } => {
        actionParseCount += 1;
        const obj = raw as { id?: unknown };
        if (typeof obj?.id !== 'string') {
          throw new Error('Expected string id in action');
        }
        return { id: Number(obj.id) };
      },
    };

    const loaderTransformSchema = {
      parse: (raw: unknown): { id: number } => {
        const obj = raw as { id?: unknown };
        if (!raw || typeof raw !== 'object' || !('id' in raw)) {
          throw new Error('Missing id');
        }
        loaderParseCount += 1;
        if (typeof obj.id !== 'string') {
          throw new Error('Expected string id in loader');
        }
        return { id: Number(obj.id) };
      },
    };

    const transformTag = createTag(() => 'transform-item');
    const transformActionLoader = serverLoader(
      async (args: { id: number }) => ({ loadedId: args.id }),
      {
        id: 'transformActionLoader',
        scope: 'private',
        schema: loaderTransformSchema,
        cacheTag: () => [transformTag()],
      },
    );

    const transformSaveAction = serverAction(
      async (args: { id: number }) => {
        invalidate('transform-item');
        return { savedId: args.id };
      },
      {
        id: 'transformSaveAction',
        schema: actionTransformSchema,
      },
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/transformSaveAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          args: { id: '7' },
          activeLoaders: [{ loaderId: 'transformActionLoader', args: { id: '7' } }],
        }),
      }),
      {
        actions: { transformSaveAction },
        loaders: { transformActionLoader },
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      actionResult: { savedId: number };
      updatedLoaders?: Record<string, { data: { loadedId: number } }>;
    };
    expect(body.actionResult).toEqual({ savedId: 7 });
    expect(body.updatedLoaders?.['transformActionLoader:{"id":"7"}']?.data).toEqual({
      loadedId: 7,
    });
    expect(actionParseCount).toBe(1);
    expect(loaderParseCount).toBe(1);
  });

  it('propagates RequestContext setCookie and setResponseHeader into handleAction HTTP response', async () => {
    const appendSpy = vi.spyOn(Headers.prototype, 'append');
    try {
      const loginAction = serverAction(
        async () => {
          const ctx = getRequestContext();
          ctx?.setCookie?.('sid', 'tok123', {
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
          });
          ctx?.setResponseHeader?.('X-Custom', '1');
          return { loggedIn: true };
        },
        { id: 'loginCookieAction' },
      );

      const res = await handleAction(
        new Request('https://example.com/_reknew/action/loginCookieAction', {
          method: 'POST',
          headers: {
            'X-Reknew-Request': '1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ args: {}, activeLoaders: [] }),
        }),
        { actions: { loginCookieAction: loginAction } },
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('x-custom')).toBe('1');
      const setCookies = res.headers.getSetCookie();
      if (setCookies.length > 0) {
        expect(setCookies.some((c) => c.includes('sid=tok123') && c.includes('HttpOnly'))).toBe(
          true,
        );
      } else {
        expect(appendSpy).toHaveBeenCalledWith(
          'Set-Cookie',
          expect.stringMatching(/sid=tok123.*HttpOnly/),
        );
      }
    } finally {
      appendSpy.mockRestore();
    }
  });

  it('cancels chunked ReadableStream immediately with 413 when incremental bytes exceed maxBodyBytes without Content-Length', async () => {
    const action = serverAction(async () => ({ ok: true }), { id: 'streamLimitAction' });
    let pulledChunks = 0;
    let cancelCount = 0;
    const encoder = new TextEncoder();

    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (pulledChunks > 20) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode('a'.repeat(200)));
      },
      cancel() {
        cancelCount += 1;
      },
    });

    const req = new Request('https://example.com/_reknew/action/streamLimitAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body,
      duplex: 'half',
    } as RequestInit);

    const res = await handleAction(req, {
      actions: { streamLimitAction: action },
      maxBodyBytes: 512,
    });

    expect(res.status).toBe(413);
    expect(cancelCount).toBe(1);
    expect(pulledChunks).toBeLessThan(20);
  });

  it('deletes parameterized memoryCache entries on bare invalidate(loader) when loaderId contains a colon', async () => {
    const colonLoader = serverLoader(async ({ id }: { id: string }) => ({ id }), {
      id: 'ns:posts',
      scope: 'public',
    });
    const memoryCache = createServerMemoryCache();
    await memoryCache.set('ns:posts:{"id":"1"}', {
      jsonPayload: JSON.stringify({ id: '1' }),
      etag: 'W/"1"',
      tags: [],
      createdAt: Date.now(),
      ttlMs: 60_000,
    });

    const action = serverAction(async () => {
      await invalidate(colonLoader);
      return { ok: true };
    });

    const req = new Request('https://example.com/_reknew/action/colonBareAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: {} }),
    });

    const res = await handleAction(req, {
      actions: { colonBareAction: action },
      memoryCache,
    });
    expect(res.status).toBe(200);
    expect(await memoryCache.get('ns:posts:{"id":"1"}')).toBeNull();
  });

  it('parses multipart/form-data cleanly, strips __reknew_activeLoaders__, delivers File objects, and runs Single-Flight refetches', async () => {
    let profileVersion = 1;
    const profileLoader = serverLoader(
      async ({ userId }: { userId: string }) => ({
        userId,
        version: profileVersion,
      }),
      { id: 'profileLoader', scope: 'private' },
    );

    const uploadAction = serverAction(
      async (formData: FormData) => {
        const title = formData.get('title');
        const avatar = formData.get('avatar');
        const hasInternalField = formData.has('__reknew_activeLoaders__');
        profileVersion += 1;
        await invalidate(profileLoader, { userId: 'u1' });
        return {
          title,
          hasInternalField,
          fileName: avatar instanceof File ? avatar.name : null,
          fileText: avatar instanceof File ? await avatar.text() : null,
        };
      },
      { id: 'uploadAction' },
    );

    const form = new FormData();
    form.append('title', 'My Avatar');
    form.append('avatar', new File(['png-bytes'], 'avatar.png', { type: 'image/png' }));
    form.append(
      '__reknew_activeLoaders__',
      JSON.stringify([{ loaderId: 'profileLoader', args: { userId: 'u1' } }]),
    );

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/uploadAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
        },
        body: form,
      }),
      {
        actions: { uploadAction },
        loaders: { profileLoader },
      },
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      actionResult?: {
        title: unknown;
        hasInternalField: boolean;
        fileName: string | null;
        fileText: string | null;
      };
      updatedLoaders?: Record<string, { data: unknown }>;
    };
    expect(json.actionResult).toEqual({
      title: 'My Avatar',
      hasInternalField: false,
      fileName: 'avatar.png',
      fileText: 'png-bytes',
    });
    expect(Object.values(json.updatedLoaders ?? {})[0]?.data).toEqual({
      userId: 'u1',
      version: 2,
    });
  });

  it('rejects oversized multipart/form-data payloads with 413 Payload Too Large', async () => {
    const uploadLimitAction = serverAction(async () => ({ ok: true }), {
      id: 'uploadLimitAction',
    });

    const form = new FormData();
    form.append('file', new File(['x'.repeat(1024)], 'big.txt', { type: 'text/plain' }));

    const res = await handleAction(
      new Request('https://example.com/_reknew/action/uploadLimitAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
        },
        body: form,
      }),
      {
        actions: { uploadLimitAction },
        maxBodyBytes: 256,
      },
    );

    expect(res.status).toBe(413);
  });
});
