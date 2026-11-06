import type { RequestContextOptions } from '../request-context';
import type { AnyServerLoader } from './public-loader';

export interface PrivateBatchHandlerOptions {
  loaders: Record<string, AnyServerLoader>;
  buildId?: string;
  userScope?: string;
  contextInit?: RequestContextOptions;
}

export async function handlePrivateBatch(
  _request: Request,
  _options: PrivateBatchHandlerOptions,
): Promise<Response> {
  throw new Error('Not implemented');
}
