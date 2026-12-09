import type { DebugLogEvent, PlatformAdapter, ReknewDebugOptions } from '../../types';
import type { ServerMemoryCache } from '../memory-cache';
import type { RequestContextOptions } from '../request-context';
import { type ActionHandlerOptions, type AnyServerAction, handleAction } from './action-handler';
import { handlePrivateBatch, type PrivateBatchHandlerOptions } from './private-batch';
import {
  type AnyServerLoader,
  handlePublicLoader,
  type PublicLoaderHandlerOptions,
} from './public-loader';

export interface RpcDispatcherOptions {
  loaders?: Record<string, AnyServerLoader>;
  actions?: Record<string, AnyServerAction>;
  buildId?: string;
  userScope?: string;
  memoryCache?: ServerMemoryCache;
  platform?: PlatformAdapter;
  contextInit?: RequestContextOptions;
  secrets?: [string, ...string[]];
  preventCrossSite?: boolean;
  requireReknewRequest?: boolean;
  maxBodyBytes?: number;
  maxPublicLoaderArgsLength?: number;
  resolvePostActionContext?: ActionHandlerOptions['resolvePostActionContext'];
  debug?: boolean | ReknewDebugOptions;
  onLog?: (event: DebugLogEvent) => void;
}

export async function handleRpcRequest(
  request: Request,
  options: RpcDispatcherOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname.startsWith('/_reknew/loader/')) {
    const loaderOptions: PublicLoaderHandlerOptions = {
      loaders: options.loaders ?? {},
      buildId: options.buildId,
      memoryCache: options.memoryCache,
      contextInit: options.contextInit,
      secrets: options.secrets,
      preventCrossSite: options.preventCrossSite,
      requireReknewRequest: options.requireReknewRequest,
      maxArgsLength: options.maxPublicLoaderArgsLength,
      platform: options.platform,
    };
    return handlePublicLoader(request, loaderOptions);
  }

  if (pathname === '/_reknew/private-batch') {
    const batchOptions: PrivateBatchHandlerOptions = {
      loaders: options.loaders ?? {},
      buildId: options.buildId,
      userScope: options.userScope,
      contextInit: options.contextInit,
    };
    return handlePrivateBatch(request, batchOptions);
  }

  if (pathname.startsWith('/_reknew/action/')) {
    const actionOptions: ActionHandlerOptions = {
      actions: options.actions ?? {},
      loaders: options.loaders,
      buildId: options.buildId,
      userScope: options.userScope,
      memoryCache: options.memoryCache,
      platform: options.platform,
      contextInit: options.contextInit,
      secrets: options.secrets,
      maxBodyBytes: options.maxBodyBytes,
      resolvePostActionContext: options.resolvePostActionContext,
      debug: options.debug,
      onLog: options.onLog,
    };
    return handleAction(request, actionOptions);
  }

  return null;
}
