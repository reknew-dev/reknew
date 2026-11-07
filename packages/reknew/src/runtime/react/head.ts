import type { HeadDefinition, HeadMetadata, InferRouteParams, ServerLoader } from '../../types';

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderHeadElements(metadata: HeadMetadata): string {
  const parts: string[] = [];

  if (metadata.title) {
    parts.push(`<title>${escapeHtml(metadata.title)}</title>`);
  }

  if (metadata.meta) {
    for (const item of metadata.meta) {
      const attrs = Object.entries(item)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}="${escapeHtml(v as string)}"`)
        .join(' ');
      parts.push(`<meta ${attrs}/>`);
    }
  }

  if (metadata.links) {
    for (const item of metadata.links) {
      const attrs = Object.entries(item)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}="${escapeHtml(v as string)}"`)
        .join(' ');
      parts.push(`<link ${attrs}/>`);
    }
  }

  if (metadata.preloadImages) {
    for (const url of metadata.preloadImages) {
      parts.push(`<link rel="preload" as="image" href="${escapeHtml(url)}" fetchpriority="high"/>`);
    }
  }

  return parts.join('\n');
}

/**
 * Creates head metadata definition with or without a server loader.
 */
export function createHead<TArgs, TData>(
  loader: ServerLoader<TArgs, TData>,
  getArgs: (context: { params: InferRouteParams<TArgs>; searchParams: URLSearchParams }) => TArgs,
  resolve: (context: {
    data: TData;
    params: InferRouteParams<TArgs>;
    searchParams: URLSearchParams;
  }) => HeadMetadata | Promise<HeadMetadata>,
): HeadDefinition<TArgs, TData>;
export function createHead<TArgs, TData>(
  loader: ServerLoader<TArgs, TData>,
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

  if (args.length === 2 && typeof args[0] === 'function' && typeof args[1] === 'function') {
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
