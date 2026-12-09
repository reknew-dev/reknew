import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  firstForwardedValue,
  nodeRequestToWebRequest,
  normalizeUrlPath,
  sendWebResponse,
} from '../../packages/reknew/src/server/http-bridge';

describe('shared Node-to-Web HTTP bridge', () => {
  it('normalizes backslash, leading double-slash, and absolute URLs safely', () => {
    expect(normalizeUrlPath('//evil.com/path?a=1')).toBe('/evil.com/path?a=1');
    expect(normalizeUrlPath('\\foo\\bar')).toBe('/foo/bar');
    expect(normalizeUrlPath('https://cdn.example.com/items/1?sort=asc#top')).toBe(
      '/items/1?sort=asc#top',
    );
    expect(normalizeUrlPath(undefined)).toBe('/');
  });

  it('extracts first forwarded header value from comma-separated strings or arrays', () => {
    expect(firstForwardedValue('https, http')).toBe('https');
    expect(firstForwardedValue(['app.example.com, internal.local'])).toBe('app.example.com');
    expect(firstForwardedValue(undefined)).toBeUndefined();
  });

  it('converts EventEmitter and AsyncIterable IncomingMessage requests and honors trustProxy', async () => {
    const getReq = {
      method: 'GET',
      url: '//evil.com/path?a=1',
      headers: {
        host: 'internal.local',
        'x-forwarded-proto': 'https, http',
        'x-forwarded-host': 'app.example.com, proxy.local',
      },
      socket: {},
    } as unknown as IncomingMessage;

    const untrustedWebReq = nodeRequestToWebRequest(getReq, false);
    expect(untrustedWebReq.url).toBe('http://internal.local/evil.com/path?a=1');

    const trustedWebReq = nodeRequestToWebRequest(getReq, true);
    expect(trustedWebReq.url).toBe('https://app.example.com/evil.com/path?a=1');

    const emitterStream = Readable.from([Buffer.from('hello '), Buffer.from('emitter')]);
    const emitterPost = Object.assign(emitterStream, {
      method: 'POST',
      url: '/submit',
      headers: { host: 'localhost', 'content-type': 'text/plain' },
      socket: {},
    }) as unknown as IncomingMessage;
    const emitterWebReq = nodeRequestToWebRequest(emitterPost, false);
    await expect(emitterWebReq.text()).resolves.toBe('hello emitter');

    const asyncOnlyPost = {
      method: 'POST',
      url: '/async-submit',
      headers: { host: 'localhost' },
      socket: {},
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('hello ');
        yield 'async';
      },
    } as unknown as IncomingMessage;
    const asyncWebReq = nodeRequestToWebRequest(asyncOnlyPost, false);
    await expect(asyncWebReq.text()).resolves.toBe('hello async');
  });

  it('streams Web Response to ServerResponse with multi Set-Cookie, HEAD skip, and drain backpressure', async () => {
    const written: Buffer[] = [];
    const headerCalls: Array<[string, string | string[]]> = [];
    const emitter = new EventEmitter();
    let endCalled = false;

    const createMockRes = (options?: { backpressureOnFirstWrite?: boolean }) => {
      let writeCount = 0;
      return Object.assign(emitter, {
        statusCode: 0,
        statusMessage: '',
        writableEnded: false,
        setHeader: vi.fn((k: string, v: string | string[]) => {
          headerCalls.push([k, v]);
        }),
        write: vi.fn((chunk: Uint8Array) => {
          written.push(Buffer.from(chunk));
          writeCount += 1;
          if (options?.backpressureOnFirstWrite && writeCount === 1) {
            setTimeout(() => emitter.emit('drain'), 5);
            return false;
          }
          return true;
        }),
        end: vi.fn(function (this: { writableEnded: boolean }) {
          this.writableEnded = true;
          endCalled = true;
        }),
      }) as unknown as ServerResponse;
    };

    const headersStub = new Headers({ 'x-test': 'yes' });
    (headersStub as unknown as { getSetCookie: () => string[] }).getSetCookie = () => [
      'a=1; Path=/',
      'b=2; HttpOnly',
    ];
    const headWebRes = {
      status: 200,
      statusText: 'OK',
      headers: headersStub,
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('should-not-write'));
          c.close();
        },
      }),
    } as unknown as Response;

    const headRes = createMockRes();
    await sendWebResponse(headRes, headWebRes, 'HEAD');
    expect(headRes.statusCode).toBe(200);
    expect(written).toHaveLength(0);
    expect(endCalled).toBe(true);
    expect(headerCalls).toContainEqual(['set-cookie', ['a=1; Path=/', 'b=2; HttpOnly']]);

    endCalled = false;
    const streamWebRes = new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('part1-'));
          c.enqueue(new TextEncoder().encode('part2'));
          c.close();
        },
      }),
      { status: 201 },
    );
    const streamRes = createMockRes({ backpressureOnFirstWrite: true });
    await sendWebResponse(streamRes, streamWebRes, 'GET');
    expect(streamRes.statusCode).toBe(201);
    expect(Buffer.concat(written).toString('utf8')).toBe('part1-part2');
    expect(endCalled).toBe(true);
  });
});
