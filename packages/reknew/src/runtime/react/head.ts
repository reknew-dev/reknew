import type {
  AnyHeadDefinition,
  HeadDefinition,
  HeadMetadata,
  HeadScriptEntry,
  InferRouteParams,
  Loader,
  ServerLoader,
} from '../../types';
import { safeJsonSerialize } from '../cache/canonical-json';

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

export function getRouteHeads(
  route:
    | { head?: AnyHeadDefinition | null; heads?: ReadonlyArray<AnyHeadDefinition> }
    | null
    | undefined,
): AnyHeadDefinition[] {
  if (!route) {
    return [];
  }
  if (route.heads && route.heads.length > 0) {
    return [...route.heads];
  }
  return route.head ? [route.head] : [];
}

function getMetaEntryKey(item: Record<string, string | undefined>): string {
  if (typeof item.name === 'string' && item.name.length > 0) {
    return `n:${item.name}`;
  }
  if (typeof item.property === 'string' && item.property.length > 0) {
    return `p:${item.property}`;
  }
  return '';
}

function getLinkDedupeKey(item: Record<string, string | undefined>): string {
  return `${item.rel ?? ''}|${item.href ?? ''}|${item.as ?? ''}`;
}

/**
 * Merges ordered hierarchical head metadata layers (root layout to leaf page) into a single metadata object.
 */
export function mergeHeadMetadata(
  layers: ReadonlyArray<HeadMetadata | null | undefined>,
): HeadMetadata {
  let lastTitle: string | undefined;
  let lastTitleLayerIdx = -1;
  let lastTemplate: string | undefined;
  let lastTemplateLayerIdx = -1;

  let mergedMeta: Array<Record<string, string | undefined>> = [];
  let mergedLinks: Array<Record<string, string | undefined>> = [];
  const preloadSet = new Set<string>();
  const mergedScripts: HeadScriptEntry[] = [];

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer) {
      continue;
    }

    if (layer.titleTemplate !== undefined) {
      lastTemplate = layer.titleTemplate;
      lastTemplateLayerIdx = i;
    }
    if (layer.title !== undefined) {
      lastTitle = layer.title;
      lastTitleLayerIdx = i;
    }

    if (layer.meta && layer.meta.length > 0) {
      const childKeys = new Set<string>();
      for (const item of layer.meta) {
        const key = getMetaEntryKey(item);
        if (key) {
          childKeys.add(key);
        }
      }
      if (childKeys.size > 0) {
        mergedMeta = mergedMeta.filter((existing) => !childKeys.has(getMetaEntryKey(existing)));
      }
      for (const item of layer.meta) {
        mergedMeta.push({ ...item });
      }
    }

    if (layer.links && layer.links.length > 0) {
      const childSingletonRels = new Set<string>();
      for (const item of layer.links) {
        if (item.rel === 'canonical' || item.rel === 'manifest') {
          childSingletonRels.add(item.rel);
        }
      }
      if (childSingletonRels.size > 0) {
        mergedLinks = mergedLinks.filter(
          (existing) => !(existing.rel && childSingletonRels.has(existing.rel)),
        );
      }
      const existingLinkKeys = new Set(mergedLinks.map(getLinkDedupeKey));
      for (const item of layer.links) {
        const key = getLinkDedupeKey(item);
        if (!existingLinkKeys.has(key)) {
          existingLinkKeys.add(key);
          mergedLinks.push({ ...item });
        }
      }
    }

    if (layer.preloadImages) {
      for (const img of layer.preloadImages) {
        if (img) {
          preloadSet.add(img);
        }
      }
    }

    if (layer.scripts) {
      for (const script of layer.scripts) {
        if (script.id) {
          const idx = mergedScripts.findIndex((s) => s.id === script.id);
          if (idx !== -1) {
            mergedScripts[idx] = { ...script };
          } else {
            mergedScripts.push({ ...script });
          }
        } else {
          mergedScripts.push({ ...script });
        }
      }
    }
  }

  let resolvedTitle = lastTitle;
  if (
    resolvedTitle !== undefined &&
    lastTemplate !== undefined &&
    lastTitleLayerIdx > lastTemplateLayerIdx &&
    lastTemplate.includes('%s')
  ) {
    resolvedTitle = lastTemplate.replace('%s', resolvedTitle);
  }

  const result: HeadMetadata = {};
  if (resolvedTitle !== undefined) {
    result.title = resolvedTitle;
  }
  if (lastTemplate !== undefined) {
    result.titleTemplate = lastTemplate;
  }
  if (mergedMeta.length > 0) {
    result.meta = mergedMeta;
  }
  if (mergedLinks.length > 0) {
    result.links = mergedLinks;
  }
  if (preloadSet.size > 0) {
    result.preloadImages = Array.from(preloadSet);
  }
  if (mergedScripts.length > 0) {
    result.scripts = mergedScripts;
  }
  return result;
}

export function renderHeadElements(metadata: HeadMetadata, options?: { nonce?: string }): string {
  const parts: string[] = [];
  const nonceAttr = options?.nonce ? ` nonce="${escapeHtml(options.nonce)}"` : '';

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

  if (metadata.scripts) {
    for (const item of metadata.scripts) {
      const idAttr = item.id ? ` id="${escapeHtml(item.id)}"` : '';
      if ('json' in item && item.type === 'application/ld+json') {
        parts.push(
          `<script type="application/ld+json"${idAttr}>${safeJsonSerialize(item.json)}</script>`,
        );
      } else if ('src' in item) {
        if (typeof item.src === 'string' && item.src.length > 0 && isSafeUrlScheme(item.src)) {
          const asyncAttr = item.async ? ' async' : '';
          const deferAttr = item.defer ? ' defer' : '';
          parts.push(
            `<script src="${escapeHtml(item.src)}"${asyncAttr}${deferAttr}${nonceAttr}${idAttr}></script>`,
          );
        }
      } else if ('inline' in item && typeof item.inline === 'string') {
        const safeInline = item.inline.replace(/<\/script/gi, '<\\/script');
        parts.push(`<script${nonceAttr}${idAttr}>${safeInline}</script>`);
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
