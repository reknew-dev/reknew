import { useCallback, useContext, useState } from 'react';
import type {
  ActionClientProxy,
  ActionResponsePayload,
  CacheClient,
  Loader,
  UseActionOptions,
  UseActionResult,
} from '../../types';
import { checkReloadRequiredHeader, getClientBuildId } from '../version-skew';
import { DataCacheContext } from './context';
import { useCache } from './use-cache';

const MAX_ACTIVE_LOADERS = 10;

function parseTargetKey(key: string): { loaderId: string; args: unknown } {
  let searchFrom = 0;
  while (searchFrom < key.length) {
    const separatorIdx = key.indexOf(':', searchFrom);
    if (separatorIdx === -1) {
      break;
    }
    const candidateArgs = key.slice(separatorIdx + 1);
    try {
      const parsedArgs = JSON.parse(candidateArgs) as unknown;
      return { loaderId: key.slice(0, separatorIdx), args: parsedArgs };
    } catch {
      searchFrom = separatorIdx + 1;
    }
  }
  const fallbackIdx = key.indexOf(':');
  return {
    loaderId: fallbackIdx !== -1 ? key.slice(0, fallbackIdx) : key,
    args: {},
  };
}

type ActionExecutor<TArgs, TResult> = (payload: {
  args: TArgs;
  activeLoaders: Array<{ loaderId: string; args: unknown }>;
}) => Promise<ActionResponsePayload<TResult> | TResult>;

async function defaultBrowserActionExecutor<TArgs, TResult>(
  actionId: string,
  payload: {
    args: TArgs;
    activeLoaders: Array<{ loaderId: string; args: unknown }>;
  },
): Promise<ActionResponsePayload<TResult>> {
  const url = `/_reknew/action/${encodeURIComponent(actionId)}`;
  const buildId = getClientBuildId();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Reknew-Request': '1',
  };
  if (buildId) {
    headers['X-Build-Id'] = buildId;
  }
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  checkReloadRequiredHeader(response.headers);

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Action failed with status ${response.status}: ${errorText}`);
  }

  return (await response.json()) as ActionResponsePayload<TResult>;
}

export function __createActionProxy<TArgs, TResult>(
  id: string,
  executor?: ActionExecutor<TArgs, TResult>,
): ActionClientProxy<TArgs, TResult> {
  const effectiveExecutor =
    executor ?? ((payload) => defaultBrowserActionExecutor<TArgs, TResult>(id, payload));

  const callable = (async (
    ...callArgs: undefined extends TArgs ? [args?: TArgs] : [args: TArgs]
  ) => {
    const args = callArgs[0] as TArgs;
    const response = await effectiveExecutor({ args, activeLoaders: [] });
    if (response && typeof response === 'object' && 'actionResult' in response) {
      return (response as ActionResponsePayload<TResult>).actionResult as TResult;
    }
    return response as TResult;
  }) as ActionClientProxy<TArgs, TResult>;

  Object.defineProperty(callable, 'id', { value: id, writable: false });
  Object.defineProperty(callable, '__executor', { value: effectiveExecutor, writable: false });

  return callable;
}

export function useAction<TArgs, TResult>(
  action: ActionClientProxy<TArgs, TResult>,
  options: UseActionOptions<TArgs, TResult> = {},
): UseActionResult<TArgs, TResult> {
  const cache = useCache();
  const context = useContext(DataCacheContext);
  const [isPending, setIsPending] = useState(false);
  const [data, setData] = useState<TResult | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);

  const execute = useCallback(
    async (
      ...callArgs: undefined extends TArgs ? [args?: TArgs] : [args: TArgs]
    ): Promise<TResult> => {
      const args = callArgs[0] as TArgs;
      setIsPending(true);
      setError(undefined);

      const rollbacks: Array<() => void> = [];
      const optimisticTargets: Array<{ loaderId: string; args: unknown }> = [];

      if (options.optimistic) {
        const optimisticCache: CacheClient = {
          ...cache,
          setData<TLArgs, TLData>(
            loader: Loader<TLArgs, TLData>,
            loaderArgs: TLArgs,
            updater: TLData | ((prev: TLData | undefined) => TLData),
          ) {
            const key = cache.getMemoizedKey(loader.id, loaderArgs);
            optimisticTargets.push({ loaderId: loader.id, args: loaderArgs });
            const rollback = cache.applyOptimistic<TLData>(key, (prev) =>
              typeof updater === 'function'
                ? (updater as (p: TLData | undefined) => TLData)(prev)
                : updater,
            );
            rollbacks.push(rollback);
          },
        };
        options.optimistic(args, optimisticCache);
      }

      const activeLoaders: Array<{ loaderId: string; args: unknown }> = [];
      const seenKeys = new Set<string>();

      const pushTarget = (loaderId: string, targetArgs: unknown) => {
        const normalizedKey = cache.getMemoizedKey(loaderId, targetArgs);
        if (activeLoaders.length >= MAX_ACTIVE_LOADERS || seenKeys.has(normalizedKey)) {
          return;
        }
        seenKeys.add(normalizedKey);
        activeLoaders.push({ loaderId, args: targetArgs });
      };

      for (const target of optimisticTargets) {
        pushTarget(target.loaderId, target.args);
      }

      const mountedLoaders = context?.getActiveLoaders() ?? [];
      for (const mounted of mountedLoaders) {
        pushTarget(mounted.loaderId, mounted.args);
      }

      const cacheTargetKeys = cache.getActionTargetKeys?.() ?? [];
      for (const key of cacheTargetKeys) {
        if (activeLoaders.length >= MAX_ACTIVE_LOADERS) {
          break;
        }
        const { loaderId, args: parsedArgs } = parseTargetKey(key);
        pushTarget(loaderId, parsedArgs);
      }

      const executor = (action as unknown as { __executor?: ActionExecutor<TArgs, TResult> })
        .__executor;

      try {
        let result: TResult;

        if (executor) {
          const response = await executor({ args, activeLoaders });
          if (
            response &&
            typeof response === 'object' &&
            ('updatedLoaders' in response ||
              'actionResult' in response ||
              'invalidatedTags' in response ||
              'rev' in response ||
              'userScope' in response)
          ) {
            const payload = response as ActionResponsePayload<TResult>;
            if (payload.userScope !== undefined) {
              cache.setUserScope(payload.userScope);
            }
            if (payload.updatedLoaders || payload.invalidatedTags || payload.rev) {
              cache.applyActionSuccess(
                payload.updatedLoaders ?? {},
                payload.invalidatedTags ?? [],
                payload.rev,
              );
            }
            for (let i = rollbacks.length - 1; i >= 0; i--) {
              rollbacks[i]?.();
            }
            result = (
              payload.actionResult !== undefined ? payload.actionResult : payload
            ) as TResult;
          } else {
            result = response as TResult;
          }
        } else {
          result = await action(args);
        }

        setData(result);
        setIsPending(false);
        options.onSuccess?.(result);
        return result;
      } catch (err: unknown) {
        for (let i = rollbacks.length - 1; i >= 0; i--) {
          rollbacks[i]?.();
        }
        const errorObj = err instanceof Error ? err : new Error(String(err));
        setError(errorObj);
        setIsPending(false);
        options.onError?.(errorObj);
        throw errorObj;
      }
    },
    [action, cache, context, options],
  );

  const reset = useCallback(() => {
    setIsPending(false);
    setData(undefined);
    setError(undefined);
  }, []);

  return {
    execute,
    isPending,
    data,
    error,
    reset,
  };
}
