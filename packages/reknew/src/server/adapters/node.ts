import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { nodeRequestToWebRequest, sendWebResponse } from '../http-bridge';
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
