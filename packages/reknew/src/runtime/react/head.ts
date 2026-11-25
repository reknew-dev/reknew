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

function formatAttributes(item: Record<string, unknown>): string {
  return Object.entries(item)
    .filter(
      ([k, v]) =>
        v !== undefined &&
        v !== null &&
        VALID_ATTR_NAME_REGEX.test(k) &&
        !EVENT_HANDLER_ATTR_REGEX.test(k),
    )
    .map(([k, v]) => `${k}="${escapeHtml(String(v))}"`)
    .join(' ');
}

export function renderHeadElements(metadata: HeadMetadata): string {
  const parts: string[] = [];

  if (metadata.title) {
    parts.push(`<title>${escapeHtml(metadata.title)}</title>`);
  }

  if (metadata.meta) {
    for (const item of metadata.meta) {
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
      if (typeof url === 'string' && url.length > 0) {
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
