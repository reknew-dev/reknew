import { describe, expect, it } from 'vitest';
import { handleRpcRequest } from '../../packages/reknew/src/server/handlers/rpc-dispatcher';
import { serverAction, serverLoader } from '../../packages/reknew/src/server/loader-action';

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
});
