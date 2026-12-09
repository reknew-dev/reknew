import type { IncomingMessage, ServerResponse } from 'node:http';

export function normalizeUrlPath(rawUrl: string | undefined): string {
  if (!rawUrl || rawUrl.length === 0) {
    return '/';
  }
  if (/^https?:\/\//i.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl);
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return '/';
    }
  }
  const normalized = rawUrl.replace(/\\/g, '/').replace(/^\/{2,}/, '/');
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

export function firstForwardedValue(
  headerValue: string | string[] | undefined,
): string | undefined {
  if (typeof headerValue === 'string') {
    const first = headerValue.split(',')[0]?.trim();
    return first && first.length > 0 ? first : undefined;
  }
  if (Array.isArray(headerValue) && headerValue.length > 0) {
    const first = headerValue[0]?.split(',')[0]?.trim();
    return first && first.length > 0 ? first : undefined;
  }
  return undefined;
}

export function nodeRequestToWebRequest(req: IncomingMessage, trustProxy = false): Request {
  const method = req.method ?? 'GET';
  const rawForwardedProto = trustProxy
    ? firstForwardedValue(req.headers['x-forwarded-proto'])?.toLowerCase()
    : undefined;
  const isTls = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  const proto =
    rawForwardedProto === 'http' || rawForwardedProto === 'https'
      ? rawForwardedProto
      : isTls
        ? 'https'
        : 'http';
  const forwardedHost = trustProxy
    ? firstForwardedValue(req.headers['x-forwarded-host'])
    : undefined;
  const host = forwardedHost ?? req.headers.host ?? 'localhost';

  const url = new URL(normalizeUrlPath(req.url), `${proto}://${host}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  if (forwardedHost) {
    headers.set('host', forwardedHost);
  }

  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers });
  }

  let body: ReadableStream<Uint8Array> | undefined;
  if (typeof req.on === 'function') {
    body = new ReadableStream<Uint8Array>({
      start(controller) {
        let settled = false;
        req.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk);
          controller.enqueue(bytes);
        });
        req.on('end', () => {
          if (settled) return;
          settled = true;
          controller.close();
        });
        req.on('aborted', () => {
          if (settled) return;
          settled = true;
          controller.error(new Error('Request aborted'));
        });
        req.on('close', () => {
          if (!settled && !req.complete) {
            settled = true;
            controller.error(new Error('Request closed prematurely'));
          }
        });
        req.on('error', (err) => {
          if (settled) return;
          settled = true;
          controller.error(err);
        });
      },
      cancel() {
        req.destroy();
      },
    });
  } else if (Symbol.asyncIterator in (req as object)) {
    body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const chunk of req as AsyncIterable<Buffer | Uint8Array | string>) {
            const bytes =
              typeof chunk === 'string'
                ? Buffer.from(chunk)
                : chunk instanceof Uint8Array
                  ? chunk
                  : new Uint8Array(chunk);
            controller.enqueue(bytes);
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });
  }

  if (!body) {
    return new Request(url, { method, headers });
  }

  const init: RequestInit & { duplex: 'half' } = {
    method,
    headers,
    body,
    duplex: 'half',
  };
  return new Request(url, init);
}

export function copyWebResponseHeaders(res: ServerResponse, headers: Headers): void {
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  headers.forEach((value, key) => {
    if (key.toLowerCase() !== 'set-cookie') {
      res.setHeader(key, value);
    }
  });
  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }
}

export async function sendWebResponse(
  res: ServerResponse,
  webResponse: Response,
  method = 'GET',
): Promise<void> {
  res.statusCode = webResponse.status;
  if (webResponse.statusText) {
    res.statusMessage = webResponse.statusText;
  }
  copyWebResponseHeaders(res, webResponse.headers);

  if (!webResponse.body || method === 'HEAD') {
    res.end();
    return;
  }

  const reader = webResponse.body.getReader();
  const supportsEvents = typeof res.once === 'function' && typeof res.off === 'function';
  let closed = false;
  const onClose = (): void => {
    closed = true;
    void reader.cancel().catch(() => {});
  };
  if (supportsEvents) {
    res.once('close', onClose);
  }

  try {
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        const canContinue = res.write(value);
        if (canContinue === false && !closed && supportsEvents) {
          await new Promise<void>((resolveDrain) => {
            const doneDrain = (): void => {
              res.off('drain', doneDrain);
              res.off('close', doneDrain);
              resolveDrain();
            };
            res.once('drain', doneDrain);
            res.once('close', doneDrain);
          });
        }
      }
    }
  } finally {
    if (supportsEvents) {
      res.off('close', onClose);
    }
    if (!res.writableEnded) {
      res.end();
    }
  }
}
