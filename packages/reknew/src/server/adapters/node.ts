import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { createLocalImageAssetLoader } from '../local-image-asset';
import { createRequestHandler, type ReknewServerOptions } from './edge';

/** Options for creating a Node.js 20+ production HTTP and static asset handler. */
export interface NodeAdapterOptions extends ReknewServerOptions {
  /** Optional directory containing built static client assets (e.g., `dist/client`). */
  clientDistDir?: string;
  /** Optional trust proxy flag to honor `X-Forwarded-Proto` and `X-Forwarded-Host`. Default: `false`. */
  trustProxy?: boolean;
}

const MIME_TYPES: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function isUnderDir(baseDir: string, targetPath: string): boolean {
  const rel = relative(baseDir, targetPath);
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function normalizeUrlPath(rawUrl: string | undefined): string {
  const value = rawUrl && rawUrl.length > 0 ? rawUrl : '/';
  const normalized = value.replace(/^\/{2,}/, '/');
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function firstForwardedValue(headerValue: string | string[] | undefined): string | undefined {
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

function nodeRequestToWebRequest(req: IncomingMessage, trustProxy: boolean): Request {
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

  const body = new ReadableStream<Uint8Array>({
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

  const init: RequestInit & { duplex: 'half' } = {
    method,
    headers,
    body,
    duplex: 'half',
  };
  return new Request(url, init);
}

async function sendWebResponse(
  res: ServerResponse,
  webResponse: Response,
  method: string,
): Promise<void> {
  res.statusCode = webResponse.status;

  const setCookies =
    typeof webResponse.headers.getSetCookie === 'function'
      ? webResponse.headers.getSetCookie()
      : [];

  webResponse.headers.forEach((value, key) => {
    if (key.toLowerCase() !== 'set-cookie') {
      res.setHeader(key, value);
    }
  });

  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }

  if (!webResponse.body || method === 'HEAD') {
    res.end();
    return;
  }

  const reader = webResponse.body.getReader();
  let closed = false;
  const onClose = (): void => {
    closed = true;
    void reader.cancel().catch(() => {});
  };
  res.once('close', onClose);

  try {
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value && value.byteLength > 0) {
        const canContinue = res.write(value);
        if (!canContinue && !closed) {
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
    res.off('close', onClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

function tryServeStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  clientDistRoot: string,
): boolean {
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    return false;
  }

  const rawUrl = req.url ?? '/';
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    res.statusCode = 400;
    res.end('Bad Request');
    return true;
  }

  if (decodedPath.includes('\0')) {
    res.statusCode = 404;
    res.end('Not Found');
    return true;
  }

  if (
    decodedPath
      .split('/')
      .filter(Boolean)
      .some((seg) => seg.startsWith('.') && seg !== '.well-known')
  ) {
    res.statusCode = 404;
    res.end('Not Found');
    return true;
  }

  const relativeUrlPath = decodedPath.replace(/^\/+/, '');
  const candidatePath = resolve(clientDistRoot, relativeUrlPath);

  if (!isUnderDir(clientDistRoot, candidatePath)) {
    res.statusCode = 404;
    res.end('Not Found');
    return true;
  }

  if (relativeUrlPath === '') {
    return false;
  }

  try {
    const stat = statSync(candidatePath);
    if (!stat.isFile()) {
      return false;
    }

    const ext = extname(candidatePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    res.statusCode = 200;
    res.setHeader('content-type', contentType);
    res.setHeader('content-length', String(stat.size));
    if (decodedPath.startsWith('/assets/')) {
      res.setHeader('cache-control', 'public, max-age=31536000, immutable');
    }

    if (method === 'HEAD') {
      res.end();
      return true;
    }

    const stream = createReadStream(candidatePath);
    res.once('close', () => {
      stream.destroy();
    });
    stream.on('error', () => {
      if (!res.headersSent) {
        res.statusCode = 500;
      }
      if (!res.writableEnded) {
        res.end();
      }
    });
    stream.pipe(res);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a Node.js `http.IncomingMessage` / `http.ServerResponse` production request handler
 * with static client asset serving, path traversal protection, and streaming Web Standards bridging.
 */
export function createNodeHandler(
  options: NodeAdapterOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const clientDistRoot = options.clientDistDir ? resolve(options.clientDistDir) : null;
  const defaultLoadLocalAsset = clientDistRoot
    ? createLocalImageAssetLoader(clientDistRoot)
    : undefined;
  const requestHandler = createRequestHandler({
    ...options,
    images:
      options.images || defaultLoadLocalAsset
        ? {
            ...options.images,
            loadLocalAsset: options.images?.loadLocalAsset ?? defaultLoadLocalAsset,
          }
        : undefined,
  });
  const trustProxy = options.trustProxy ?? false;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (clientDistRoot && tryServeStaticAsset(req, res, clientDistRoot)) {
        return;
      }

      const webRequest = nodeRequestToWebRequest(req, trustProxy);
      const webResponse = await requestHandler(webRequest);
      await sendWebResponse(res, webResponse, req.method ?? 'GET');
    } catch {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'text/plain; charset=utf-8');
      }
      if (!res.writableEnded) {
        res.end('Internal Server Error');
      }
    }
  };
}
