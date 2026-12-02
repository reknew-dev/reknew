import { readBytesWithLimit } from '../read-body';

/** Options for configuring the built-in `/_reknew/image` optimization handler. */
export interface ImageHandlerOptions {
  /** Allowed image widths (default: [384, 640, 750, 1080, 1200, 1920, 3840]). */
  allowedWidths?: number[];
  /** Allowed remote hostnames for optimizing external https:// images (default: none, blocking SSRF). */
  remoteDomains?: string[];
  /** Callback that loads a local static asset (pathname starting with '/') as bytes and content-type. */
  loadLocalAsset?: (pathname: string) => Promise<{ bytes: Uint8Array; contentType: string } | null>;
  /** Optional custom image transformer (defaults to dynamic import('sharp') when available in Node.js). */
  transformImage?: (params: {
    bytes: Uint8Array;
    width: number;
    quality: number;
    format: 'avif' | 'webp' | 'original';
  }) => Promise<{ bytes: Uint8Array; contentType: string }>;
  /** Maximum source image size in bytes (default: 10MB). */
  maxSourceBytes?: number;
}

const DEFAULT_ALLOWED_WIDTHS = [
  16, 32, 48, 64, 96, 128, 200, 256, 300, 384, 400, 480, 500, 600, 640, 750, 800, 828, 1024, 1080,
  1200, 1920, 2048, 3840,
];
const DEFAULT_MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const INTEGER_STRING_RE = /^\d+$/;

function isAllowedWidth(width: number, allowedWidths: number[]): boolean {
  if (!Number.isInteger(width) || width <= 0) {
    return false;
  }
  for (const base of allowedWidths) {
    if (width === base || width === base * 2) {
      return true;
    }
  }
  return false;
}

function normalizeHostname(rawHostname: string): string {
  const unbracketed =
    rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;
  return unbracketed.replace(/\.+$/, '').toLowerCase();
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!INTEGER_STRING_RE.test(part)) {
      return false;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return false;
    }
    nums.push(n);
  }
  const a = nums[0] ?? -1;
  const b = nums[1] ?? -1;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  return false;
}

function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname);
  if (!host) {
    return true;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (INTEGER_STRING_RE.test(host) || host.startsWith('0x')) {
    return true;
  }
  if (isPrivateIpv4(host)) {
    return true;
  }
  if (host.includes(':')) {
    if (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80:') ||
      host.startsWith('::ffff:')
    ) {
      return true;
    }
  }
  return false;
}

function negotiateOutputFormat(acceptHeader: string | null): 'avif' | 'webp' | 'original' {
  if (!acceptHeader) {
    return 'original';
  }
  const lower = acceptHeader.toLowerCase();
  if (lower.includes('image/avif')) {
    return 'avif';
  }
  if (lower.includes('image/webp')) {
    return 'webp';
  }
  return 'original';
}

interface SharpInstanceLike {
  rotate(): SharpInstanceLike;
  resize(options: { width: number; withoutEnlargement?: boolean }): SharpInstanceLike;
  avif(options: { quality: number }): SharpInstanceLike;
  webp(options: { quality: number }): SharpInstanceLike;
  toBuffer(): Promise<Uint8Array>;
}

async function tryTransformWithSharp(params: {
  bytes: Uint8Array;
  width: number;
  quality: number;
  format: 'avif' | 'webp' | 'original';
  originalContentType: string;
}): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  try {
    const sharpPkgName = 'sharp';
    const loaded = (await import(/* @vite-ignore */ sharpPkgName)) as {
      default?: (input: Uint8Array) => SharpInstanceLike;
    };
    const sharpFn = loaded.default;
    if (typeof sharpFn !== 'function') {
      return null;
    }
    let pipeline = sharpFn(params.bytes).rotate().resize({
      width: params.width,
      withoutEnlargement: true,
    });
    let outputContentType = params.originalContentType;
    if (params.format === 'avif') {
      pipeline = pipeline.avif({ quality: params.quality });
      outputContentType = 'image/avif';
    } else if (params.format === 'webp') {
      pipeline = pipeline.webp({ quality: params.quality });
      outputContentType = 'image/webp';
    }
    const outputBytes = await pipeline.toBuffer();
    return {
      bytes: new Uint8Array(outputBytes),
      contentType: outputContentType,
    };
  } catch {
    return null;
  }
}

async function loadRemoteAsset(
  rawUrl: string,
  remoteDomains: string[],
  maxSourceBytes: number,
): Promise<
  { ok: true; bytes: Uint8Array; contentType: string } | { ok: false; response: Response }
> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl);
  } catch {
    return { ok: false, response: new Response('Invalid remote URL', { status: 400 }) };
  }

  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    return { ok: false, response: new Response('Forbidden image scheme', { status: 403 }) };
  }
  if (targetUrl.username || targetUrl.password) {
    return { ok: false, response: new Response('Forbidden credentials in URL', { status: 403 }) };
  }
  if (isPrivateOrLocalHostname(targetUrl.hostname)) {
    return { ok: false, response: new Response('Forbidden remote host', { status: 403 }) };
  }

  const normalizedHost = normalizeHostname(targetUrl.hostname);
  const isAllowlisted = remoteDomains.some(
    (domain) => normalizeHostname(domain) === normalizedHost,
  );
  if (!isAllowlisted) {
    return { ok: false, response: new Response('Forbidden remote domain', { status: 403 }) };
  }

  const upstreamRes = await fetch(targetUrl.href, { redirect: 'manual' });
  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    await upstreamRes.body?.cancel().catch(() => {});
    return { ok: false, response: new Response('Forbidden upstream redirect', { status: 403 }) };
  }
  if (!upstreamRes.ok) {
    await upstreamRes.body?.cancel().catch(() => {});
    return {
      ok: false,
      response: new Response('Upstream image error', {
        status: upstreamRes.status === 404 ? 404 : 502,
      }),
    };
  }

  const readResult = await readBytesWithLimit(upstreamRes, maxSourceBytes);
  if (!readResult.ok) {
    return { ok: false, response: new Response('Source image too large', { status: 413 }) };
  }

  const contentType = upstreamRes.headers.get('content-type') ?? 'application/octet-stream';
  return { ok: true, bytes: readResult.bytes, contentType };
}

async function resolveLocalImageAsset(
  rawUrl: string,
  maxSourceBytes: number,
  loadLocalAsset?: ImageHandlerOptions['loadLocalAsset'],
): Promise<
  { ok: true; bytes: Uint8Array; contentType: string } | { ok: false; response: Response }
> {
  const withoutQueryOrHash = rawUrl.split(/[?#]/)[0] ?? rawUrl;
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(withoutQueryOrHash);
  } catch {
    return { ok: false, response: new Response('Invalid URL encoding', { status: 400 }) };
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return { ok: false, response: new Response('Invalid image path', { status: 400 }) };
  }
  if (!decodedPath.startsWith('/') || decodedPath.startsWith('//')) {
    return { ok: false, response: new Response('Invalid image path', { status: 400 }) };
  }
  if (decodedPath.split('/').some((seg) => seg === '..')) {
    return { ok: false, response: new Response('Forbidden image path', { status: 403 }) };
  }

  const loaded = loadLocalAsset ? await loadLocalAsset(decodedPath) : null;
  if (!loaded) {
    return { ok: false, response: new Response('Image not found', { status: 404 }) };
  }
  if (loaded.bytes.byteLength > maxSourceBytes) {
    return { ok: false, response: new Response('Source image too large', { status: 413 }) };
  }

  return { ok: true, bytes: loaded.bytes, contentType: loaded.contentType };
}

/**
 * Web Standards handler for the built-in `/_reknew/image` endpoint featuring width/quality
 * validation, SSRF domain guards, SVG sandboxing, optional sharp resizing, and immutable caching.
 */
export async function handleImageRequest(
  request: Request,
  options: ImageHandlerOptions = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  }

  const reqUrl = new URL(request.url);
  const rawImageUrl = reqUrl.searchParams.get('url');
  if (!rawImageUrl || rawImageUrl.trim().length === 0) {
    return new Response('Missing url parameter', { status: 400 });
  }
  if (rawImageUrl.includes('\0')) {
    return new Response('Invalid url parameter', { status: 400 });
  }

  const allowedWidths = options.allowedWidths ?? DEFAULT_ALLOWED_WIDTHS;
  const widthRaw = reqUrl.searchParams.get('w');
  if (!widthRaw || !INTEGER_STRING_RE.test(widthRaw)) {
    return new Response('Invalid w parameter', { status: 400 });
  }
  const width = Number(widthRaw);
  if (!isAllowedWidth(width, allowedWidths)) {
    return new Response('Disallowed image width', { status: 400 });
  }

  const qualityRaw = reqUrl.searchParams.get('q');
  let quality = 80;
  if (qualityRaw !== null) {
    if (!INTEGER_STRING_RE.test(qualityRaw)) {
      return new Response('Invalid q parameter', { status: 400 });
    }
    quality = Number(qualityRaw);
    if (quality < 1 || quality > 100) {
      return new Response('Invalid q range', { status: 400 });
    }
  }

  const maxSourceBytes = options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const trimmedUrl = rawImageUrl.trim();
  const isRemoteHttp = /^https?:\/\//i.test(trimmedUrl);
  const hasOtherScheme =
    !trimmedUrl.startsWith('/') && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmedUrl);
  if (hasOtherScheme && !isRemoteHttp) {
    return new Response('Forbidden URL scheme', { status: 403 });
  }

  const source = isRemoteHttp
    ? await loadRemoteAsset(trimmedUrl, options.remoteDomains ?? [], maxSourceBytes)
    : await resolveLocalImageAsset(trimmedUrl, maxSourceBytes, options.loadLocalAsset);

  if (!source.ok) {
    return source.response;
  }

  const normalizedContentType = source.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!normalizedContentType.startsWith('image/')) {
    return new Response('Unsupported Media Type', { status: 415 });
  }

  const headers = new Headers({
    'Cache-Control': 'public, max-age=31536000, immutable',
    Vary: 'Accept',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });

  if (normalizedContentType === 'image/svg+xml') {
    headers.set('Content-Type', 'image/svg+xml');
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
    return new Response(method === 'HEAD' ? null : (source.bytes as BodyInit), {
      status: 200,
      headers,
    });
  }

  const format = negotiateOutputFormat(request.headers.get('accept'));
  let outputBytes = source.bytes;
  let outputContentType = source.contentType;

  if (options.transformImage) {
    const transformed = await options.transformImage({
      bytes: source.bytes,
      width,
      quality,
      format,
    });
    outputBytes = transformed.bytes;
    outputContentType = transformed.contentType;
  } else {
    const sharpTransformed = await tryTransformWithSharp({
      bytes: source.bytes,
      width,
      quality,
      format,
      originalContentType: source.contentType,
    });
    if (sharpTransformed) {
      outputBytes = sharpTransformed.bytes;
      outputContentType = sharpTransformed.contentType;
    }
  }

  headers.set('Content-Type', outputContentType);
  return new Response(method === 'HEAD' ? null : (outputBytes as BodyInit), {
    status: 200,
    headers,
  });
}
