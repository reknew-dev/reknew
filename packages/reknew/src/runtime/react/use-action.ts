import { useCallback, useContext, useState } from 'react';
import type {
  ActionClientProxy,
  ActionResponsePayload,
  UseActionOptions,
  UseActionResult,
} from '../../types';
import { DataCacheContext } from './context';
import { useCache } from './use-cache';

type ActionExecutor<TArgs, TResult> = (payload: {
  args: TArgs;
  activeLoaders: Array<{ loaderId: string; args: unknown }>;
}) => Promise<ActionResponsePayload<TResult> | TResult>;

export function __createActionProxy<TArgs, TResult>(
  id: string,
  executor?: ActionExecutor<TArgs, TResult>,
): ActionClientProxy<TArgs, TResult> {
  const callable = (async (args: TArgs) => {
    if (executor) {
      const response = await executor({ args, activeLoaders: [] });
      if (response && typeof response === 'object' && 'actionResult' in response) {
        return (response as ActionResponsePayload<TResult>).actionResult as TResult;
      }
      return response as TResult;
    }
    return args as unknown as TResult;
  }) as ActionClientProxy<TArgs, TResult>;

  Object.defineProperty(callable, 'id', { value: id, writable: false });
  if (executor) {
    Object.defineProperty(callable, '__executor', { value: executor, writable: false });
  }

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
    async (args: TArgs): Promise<TResult> => {
      setIsPending(true);
      setError(undefined);

      if (options.optimistic) {
        options.optimistic(args, cache);
      }

      const activeLoaders = context?.getActiveLoaders() ?? [];
      const executor = (action as unknown as { __executor?: ActionExecutor<TArgs, TResult> })
        .__executor;

      try {
        let result: TResult;

        if (executor) {
          const response = await executor({ args, activeLoaders });
          if (response && typeof response === 'object' && 'updatedLoaders' in response) {
            const payload = response as ActionResponsePayload<TResult>;
            if (payload.updatedLoaders || payload.invalidatedTags) {
              cache.applyActionSuccess(payload.updatedLoaders ?? {}, payload.invalidatedTags ?? []);
            }
            if (payload.userScope !== undefined) {
              cache.setUserScope(payload.userScope);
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
