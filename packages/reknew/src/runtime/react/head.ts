import type {
  HeadDefinition,
  HeadMetadata,
  InferRouteParams,
  Loader,
  ServerLoader,
} from '../../types';

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const VALID_ATTR_NAME_REGEX = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;
const EVENT_HANDLER_ATTR_REGEX = /^on/i;

const SAFE_URL_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

export function isSafeUrlScheme(url: string): boolean {
  let normalized = '';
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      continue;
    }
    normalized += url.charAt(i).toLowerCase();
  }
  const schemeMatch = normalized.match(/^([a-z][a-z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    return scheme !== undefined && SAFE_URL_SCHEMES.has(scheme);
  }
  return true;
}

function isSafeSrcset(srcset: string): boolean {
  const candidates = srcset.split(',');
  for (const candidate of candidates) {
    const urlPart = candidate.trim().split(/\s+/)[0];
    if (urlPart && !isSafeUrlScheme(urlPart)) {
      return false;
    }
  }
  return true;
}

export function isUnsafeMetaRefresh(item: Record<string, unknown>): boolean {
  let httpEquiv: string | undefined;
  let content: string | undefined;
  for (const [k, v] of Object.entries(item)) {
    const lower = k.toLowerCase();
    if (lower === 'http-equiv' && v !== undefined && v !== null) {
      httpEquiv = String(v).trim().toLowerCase();
    } else if (lower === 'content' && v !== undefined && v !== null) {
      content = String(v);
    }
  }
  if (httpEquiv !== 'refresh' || !content) {
    return false;
  }
  const normalized = content.replace(/[\r\n]+/g, ' ').trim();
  const match = normalized.match(/^[0-9.]+\s*[;,\s]\s*(?:url\s*=\s*)?(['"]?)(.+)$/i);
  if (match?.[2]) {
    const rawUrl = match[2].trim().replace(/['";\s]+$/, '');
    return !isSafeUrlScheme(rawUrl);
  }
  return false;
}

export function sanitizeHeadAttributes(item: Record<string, unknown>): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(item)) {
    if (
      v === undefined ||
      v === null ||
      !VALID_ATTR_NAME_REGEX.test(k) ||
      EVENT_HANDLER_ATTR_REGEX.test(k)
    ) {
      continue;
    }
    const lower = k.toLowerCase();
    if (lower === 'href' && !isSafeUrlScheme(String(v))) {
      continue;
    }
    if (lower === 'imagesrcset' && !isSafeSrcset(String(v))) {
      continue;
    }
    result.push([k, String(v)]);
  }
  return result;
}

function formatAttributes(item: Record<string, unknown>): string {
  return sanitizeHeadAttributes(item)
    .map(([k, v]) => `${k}="${escapeHtml(v)}"`)
    .join(' ');
}

export function renderHeadElements(metadata: HeadMetadata): string {
  const parts: string[] = [];

  if (metadata.title) {
    parts.push(`<title>${escapeHtml(metadata.title)}</title>`);
  }

  if (metadata.meta) {
    for (const item of metadata.meta) {
      if (isUnsafeMetaRefresh(item)) {
        continue;
      }
      const attrs = formatAttributes(item);
      if (attrs) {
        parts.push(`<meta ${attrs}/>`);
      }
    }
  }

  if (metadata.links) {
    for (const item of metadata.links) {
      const attrs = formatAttributes(item);
      if (attrs) {
        parts.push(`<link ${attrs}/>`);
      }
    }
  }

  if (metadata.preloadImages) {
    for (const url of metadata.preloadImages) {
      if (typeof url === 'string' && url.length > 0 && isSafeUrlScheme(url)) {
        parts.push(
          `<link rel="preload" as="image" href="${escapeHtml(url)}" fetchpriority="high"/>`,
        );
      }
    }
  }

  return parts.join('\n');
}

function isLoaderLike(value: unknown): boolean {
  return (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null && 'id' in value && 'read' in value)
  );
}

/**
 * Creates head metadata definition with or without a server loader.
 */
export function createHead<TArgs, TData>(
  loader: Loader<TArgs, TData>,
  getArgs: (context: { params: InferRouteParams<TArgs>; searchParams: URLSearchParams }) => TArgs,
  resolve: (context: {
    data: TData;
    params: InferRouteParams<TArgs>;
    searchParams: URLSearchParams;
  }) => HeadMetadata | Promise<HeadMetadata>,
): HeadDefinition<TArgs, TData>;
export function createHead<TArgs, TData>(
  loader: Loader<TArgs, TData>,
  resolve: (context: {
    data: TData;
    params: InferRouteParams<TArgs>;
    searchParams: URLSearchParams;
  }) => HeadMetadata | Promise<HeadMetadata>,
): HeadDefinition<TArgs, TData>;
export function createHead(
  resolve: (context: {
    params: Record<string, string>;
    searchParams: URLSearchParams;
  }) => HeadMetadata | Promise<HeadMetadata>,
): HeadDefinition<void, void>;

// biome-ignore lint/suspicious/noExplicitAny: implementation signature for overloaded helper
export function createHead(...args: any[]): HeadDefinition<any, any> {
  if (args.length === 3) {
    const [loader, getArgs, resolve] = args;
    return {
      loader: loader as ServerLoader<unknown, unknown>,
      getArgs,
      resolve,
    };
  }

  if (args.length === 2 && isLoaderLike(args[0]) && typeof args[1] === 'function') {
    const [loader, resolve] = args;
    return {
      loader: loader as ServerLoader<unknown, unknown>,
      getArgs: ({ params }: { params: unknown }) => params,
      resolve,
    };
  }

  const [resolve] = args;
  return {
    resolve,
  };
}
