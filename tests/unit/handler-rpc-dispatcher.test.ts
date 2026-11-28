import { describe, expect, it } from 'vitest';
import { handleRpcRequest } from '../../packages/reknew/src/server/handlers/rpc-dispatcher';
import {
  createTag,
  invalidate,
  serverAction,
  serverLoader,
} from '../../packages/reknew/src/server/loader-action';

describe('Unified RPC Request Dispatcher (handleRpcRequest)', () => {
  const testLoader = serverLoader(async () => ({ message: 'public' }), {
    id: 'testLoader',
    scope: 'public',
    schema: { parse: (d) => d },
  });

  const testAction = serverAction(async () => ({ done: true }), {
    id: 'testAction',
  });

  const options = {
    loaders: { testLoader },
    actions: { testAction },
  };

  it('routes /_reknew/loader/:loaderId to public loader handler', async () => {
    const req = new Request('https://example.com/_reknew/loader/testLoader');
    const res = await handleRpcRequest(req, options);

    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    const json = await res?.json();
    expect(json.data).toEqual({ message: 'public' });
  });

  it('routes /_reknew/private-batch to private batch handler', async () => {
    const req = new Request('https://example.com/_reknew/private-batch', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ loaders: [] }),
    });

    const res = await handleRpcRequest(req, options);
    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    const json = await res?.json();
    expect(json.notModified).toEqual([]);
  });

  it('routes /_reknew/action/:actionId to action handler', async () => {
    const req = new Request('https://example.com/_reknew/action/testAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: {} }),
    });

    const res = await handleRpcRequest(req, options);
    expect(res).not.toBeNull();
    expect(res?.status).toBe(200);
    const json = await res?.json();
    expect(json.actionResult).toEqual({ done: true });
  });

  it('returns null for non-RPC paths', async () => {
    const req1 = new Request('https://example.com/');
    const res1 = await handleRpcRequest(req1, options);
    expect(res1).toBeNull();

    const req2 = new Request('https://example.com/api/articles');
    const res2 = await handleRpcRequest(req2, options);
    expect(res2).toBeNull();
  });

  it('forwards secrets to handleAction so revision tokens are issued on tag invalidation', async () => {
    const postTag = createTag(() => 'posts-list');
    const invalidateAction = serverAction(
      async () => {
        invalidate(postTag());
        return { ok: true };
      },
      { id: 'invalidateAction' },
    );

    const req = new Request('https://example.com/_reknew/action/invalidateAction', {
      method: 'POST',
      headers: {
        'X-Reknew-Request': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ args: {} }),
    });

    const res = await handleRpcRequest(req, {
      actions: { invalidateAction },
      secrets: ['rpc-dispatcher-secret-key-32-chars!'],
    });

    expect(res?.status).toBe(200);
    const json = await res?.json();
    expect(json.invalidatedTags).toEqual(['posts-list']);
    expect(typeof json.rev).toBe('string');
    expect(json.rev.length).toBeGreaterThan(0);
  });

  it('forwards maxBodyBytes and resolvePostActionContext to handleAction', async () => {
    const loginAction = serverAction(async () => ({ ok: true }), {
      id: 'rpcPostCtxAction',
    });

    const oversizeRes = await handleRpcRequest(
      new Request('https://example.com/_reknew/action/rpcPostCtxAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: { payload: 'a'.repeat(120) } }),
      }),
      {
        actions: { rpcPostCtxAction: loginAction },
        maxBodyBytes: 64,
      },
    );
    expect(oversizeRes?.status).toBe(413);

    const okRes = await handleRpcRequest(
      new Request('https://example.com/_reknew/action/rpcPostCtxAction', {
        method: 'POST',
        headers: {
          'X-Reknew-Request': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ args: {} }),
      }),
      {
        actions: { rpcPostCtxAction: loginAction },
        userScope: 'guest',
        resolvePostActionContext: async () => ({
          userScope: 'hmac_updated',
        }),
      },
    );
    expect(okRes?.status).toBe(200);
    const okJson = (await okRes?.json()) as { userScope?: string };
    expect(okJson.userScope).toBe('hmac_updated');
  });
});
