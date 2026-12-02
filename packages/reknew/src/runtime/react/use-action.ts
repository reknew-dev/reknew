import { useCallback, useContext, useRef, useState } from 'react';
import type {
  ActionClientProxy,
  ActionResponsePayload,
  CacheClient,
  Loader,
  UseActionOptions,
  UseActionResult,
} from '../../types';
import { parseCacheKey } from '../cache/canonical-json';
import { checkReloadRequiredHeader, getClientBuildId } from '../version-skew';
import { DataCacheContext } from './context';
import { useCache } from './use-cache';

const MAX_ACTIVE_LOADERS = 10;
const ACTION_META_KEYS = new Set([
  'userScope',
  'updatedLoaders',
  'invalidatedTags',
  'invalidatedKeys',
  'rev',
]);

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
    'X-Reknew-Request': '1',
  };
  if (buildId) {
    headers['X-Build-Id'] = buildId;
  }

  let body: BodyInit;
  if (typeof FormData !== 'undefined' && payload.args instanceof FormData) {
    const formBody = new FormData();
    payload.args.forEach((value, key) => {
      formBody.append(key, value);
    });
    if (payload.activeLoaders.length > 0) {
      formBody.append('__reknew_activeLoaders__', JSON.stringify(payload.activeLoaders));
    }
    body = formBody;
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body,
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
  const pendingCountRef = useRef(0);
  const callSeqRef = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const execute = useCallback(
    async (
      ...callArgs: undefined extends TArgs ? [args?: TArgs] : [args: TArgs]
    ): Promise<TResult> => {
      const args = callArgs[0] as TArgs;
      const callId = ++callSeqRef.current;
      pendingCountRef.current += 1;
      setIsPending(true);
      setError(undefined);

      const rollbacks: Array<() => void> = [];
      const optimisticTargets: Array<{ loaderId: string; args: unknown }> = [];

      try {
        const currentOptions = optionsRef.current;
        if (currentOptions.optimistic) {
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
              ) as (() => void) & { key?: string; overlayId?: string };
              rollback.key = key;
              rollbacks.push(rollback);
            },
          };
          currentOptions.optimistic(args, optimisticCache);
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
          const { loaderId, args: parsedArgs } = parseCacheKey(key);
          pushTarget(loaderId, parsedArgs ?? {});
        }

        const executor = (action as unknown as { __executor?: ActionExecutor<TArgs, TResult> })
          .__executor;

        let result: TResult;

        if (executor) {
          const response = await executor({ args, activeLoaders });
          if (
            response &&
            typeof response === 'object' &&
            ('updatedLoaders' in response ||
              'actionResult' in response ||
              'invalidatedTags' in response ||
              'invalidatedKeys' in response ||
              'rev' in response ||
              'userScope' in response)
          ) {
            const payload = response as ActionResponsePayload<TResult>;
            if (payload.userScope !== undefined) {
              cache.setUserScope(payload.userScope);
            }
            const updatedKeys = new Set(Object.keys(payload.updatedLoaders ?? {}));
            const overlayIds = new Set(
              rollbacks
                .map((r) => (r as { overlayId?: string }).overlayId)
                .filter((id): id is string => typeof id === 'string'),
            );
            const appliedSuccess = Boolean(
              payload.updatedLoaders ||
                payload.invalidatedTags ||
                payload.invalidatedKeys ||
                payload.rev,
            );
            if (appliedSuccess) {
              cache.applyActionSuccess(
                payload.updatedLoaders ?? {},
                payload.invalidatedTags ?? [],
                payload.rev,
                false,
                overlayIds,
                payload.invalidatedKeys,
              );
            }
            for (let i = rollbacks.length - 1; i >= 0; i--) {
              const rb = rollbacks[i] as
                | ((() => void) & { key?: string; overlayId?: string })
                | undefined;
              if (!rb) continue;
              if (appliedSuccess && rb.overlayId && rb.key && updatedKeys.has(rb.key)) {
                continue;
              }
              rb();
            }
            if ('actionResult' in payload) {
              result = payload.actionResult as TResult;
            } else if (Object.keys(payload).every((k) => ACTION_META_KEYS.has(k))) {
              result = undefined as TResult;
            } else {
              result = payload as unknown as TResult;
            }
          } else {
            for (let i = rollbacks.length - 1; i >= 0; i--) {
              rollbacks[i]?.();
            }
            result = response as TResult;
          }
        } else {
          result = await action(args);
          for (let i = rollbacks.length - 1; i >= 0; i--) {
            rollbacks[i]?.();
          }
        }

        if (callId === callSeqRef.current) {
          setData(result);
        }
        optionsRef.current.onSuccess?.(result);
        return result;
      } catch (err: unknown) {
        for (let i = rollbacks.length - 1; i >= 0; i--) {
          rollbacks[i]?.();
        }
        const errorObj = err instanceof Error ? err : new Error(String(err));
        if (callId === callSeqRef.current) {
          setError(errorObj);
        }
        optionsRef.current.onError?.(errorObj);
        throw errorObj;
      } finally {
        pendingCountRef.current = Math.max(0, pendingCountRef.current - 1);
        setIsPending(pendingCountRef.current > 0);
      }
    },
    [action, cache, context],
  );

  const reset = useCallback(() => {
    callSeqRef.current += 1;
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
