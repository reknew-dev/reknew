import type { ServerAction } from '../loader-action';
import type { ServerMemoryCache } from '../memory-cache';
import type { RequestContextOptions } from '../request-context';
import type { AnyServerLoader } from './public-loader';

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous action registry
export type AnyServerAction = ServerAction<any, any>;

export interface ActionHandlerOptions {
  actions: Record<string, AnyServerAction>;
  loaders?: Record<string, AnyServerLoader>;
  buildId?: string;
  userScope?: string;
  memoryCache?: ServerMemoryCache;
  contextInit?: RequestContextOptions;
}

export async function handleAction(
  _request: Request,
  _options: ActionHandlerOptions,
): Promise<Response> {
  throw new Error('Not implemented');
}
