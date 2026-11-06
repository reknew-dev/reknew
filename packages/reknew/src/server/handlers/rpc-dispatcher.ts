import type { ServerMemoryCache } from '../memory-cache';
import type { RequestContextOptions } from '../request-context';
import type { AnyServerAction } from './action-handler';
import type { AnyServerLoader } from './public-loader';

export interface RpcDispatcherOptions {
  loaders?: Record<string, AnyServerLoader>;
  actions?: Record<string, AnyServerAction>;
  buildId?: string;
  userScope?: string;
  memoryCache?: ServerMemoryCache;
  contextInit?: RequestContextOptions;
}

export async function handleRpcRequest(
  _request: Request,
  _options: RpcDispatcherOptions,
): Promise<Response | null> {
  throw new Error('Not implemented');
}
