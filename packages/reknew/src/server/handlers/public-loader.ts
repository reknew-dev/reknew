import type { ServerLoader } from '../loader-action';
import type { ServerMemoryCache } from '../memory-cache';
import type { RequestContextOptions } from '../request-context';

export interface PublicLoaderHandlerOptions {
  loaders: Record<string, ServerLoader<unknown, unknown>>;
  buildId?: string;
  memoryCache?: ServerMemoryCache;
  contextInit?: RequestContextOptions;
}

export async function handlePublicLoader(
  _request: Request,
  _options: PublicLoaderHandlerOptions,
): Promise<Response> {
  throw new Error('Not implemented');
}
