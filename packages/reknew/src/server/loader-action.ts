import { __createLoaderProxy } from '../runtime/react/use-loader-data';
import type {
  CacheTag,
  LoaderOptions,
  NotFoundEnvelope,
  OptionalArgsTuple,
  RedirectEnvelope,
  ServerAction,
  ServerActionOptions,
  ServerLoader,
} from '../types';
import {
  buildLoaderCacheKey,
  evaluateLoaderTagsSafe,
  parseLoaderArgsSafe,
  parseSchemaWithEmptyObjectFallback,
} from './loader-key';
import type { RequestContextData } from './request-context';

export type { ServerAction, ServerActionOptions, ServerLoader };

let loaderCounter = 0;
let actionCounter = 0;

type RequestContextRunner = <T>(ctx: RequestContextData, fn: () => T | Promise<T>) => Promise<T>;

const globalRegistry = globalThis as unknown as {
  __REKNEW_LOADERS__?: Map<string, ServerLoader<unknown, unknown>>;
  __REKNEW_ACTIONS__?: Map<string, ServerAction<unknown, unknown>>;
  __REKNEW_CTX_GETTER__?: () => RequestContextData | undefined;
  __REKNEW_CTX_RUNNER__?: RequestContextRunner;
};

if (!globalRegistry.__REKNEW_LOADERS__) {
  globalRegistry.__REKNEW_LOADERS__ = new Map();
}
const serverLoadersById = globalRegistry.__REKNEW_LOADERS__;

if (!globalRegistry.__REKNEW_ACTIONS__) {
  globalRegistry.__REKNEW_ACTIONS__ = new Map();
}
const serverActionsById = globalRegistry.__REKNEW_ACTIONS__;

export function setRequestContextGetter(getter: () => RequestContextData | undefined): void {
  globalRegistry.__REKNEW_CTX_GETTER__ = getter;
}

export function setRequestContextRunner(runner: RequestContextRunner): void {
  globalRegistry.__REKNEW_CTX_RUNNER__ = runner;
}

export function getRequestContext(): RequestContextData | undefined {
  return globalRegistry.__REKNEW_CTX_GETTER__?.();
}

export function runWithRequestContext<T>(
  ctx: RequestContextData,
  fn: () => T | Promise<T>,
): Promise<T> {
  const runner = globalRegistry.__REKNEW_CTX_RUNNER__;
  if (runner) {
    return runner(ctx, fn);
  }
  return Promise.resolve(fn());
}

export function getServerLoaderById(id: string): ServerLoader<unknown, unknown> | undefined {
  return serverLoadersById.get(id);
}

export function getAllServerLoaders(): Map<string, ServerLoader<unknown, unknown>> {
  return new Map(serverLoadersById);
}

export function getServerActionById(id: string): ServerAction<unknown, unknown> | undefined {
  return serverActionsById.get(id);
}

export function getAllServerActions(): Map<string, ServerAction<unknown, unknown>> {
  return new Map(serverActionsById);
}

export function createTag<TArgs extends unknown[]>(
  tagGen: (...args: TArgs) => string,
): (...args: TArgs) => CacheTag {
  return (...args: TArgs) => tagGen(...args) as CacheTag;
}

export function invalidate(target: unknown, args?: unknown): void {
  const ctx = getRequestContext();
  if (!ctx) {
    return;
  }

  if (typeof target === 'string') {
    ctx.invalidatedTags.add(target);
  } else if (
    (typeof target === 'object' || typeof target === 'function') &&
    target !== null &&
    'id' in target
  ) {
    const loader = target as {
      id: string;
      acceptsZeroArgs?: boolean;
      options?: {
        cacheTag?: (a: unknown) => CacheTag[];
        schema?: { parse: (a: unknown) => unknown };
      };
    };
    const loaderRef = {
      options: loader.options as Parameters<typeof parseLoaderArgsSafe>[0]['options'],
    };
    if (args !== undefined) {
      ctx.invalidatedKeys.add(buildLoaderCacheKey(loader.id, args));
      const parsed = parseLoaderArgsSafe(loaderRef, args);
      if (parsed.ok) {
        ctx.invalidatedKeys.add(buildLoaderCacheKey(loader.id, parsed.value));
        for (const t of evaluateLoaderTagsSafe(loaderRef, parsed.value)) {
          ctx.invalidatedTags.add(t);
        }
      }
    } else {
      ctx.invalidatedKeys.add(loader.id);
      if (loader.options?.schema) {
        let parsed = parseLoaderArgsSafe(loaderRef, {});
        if (!parsed.ok) {
          parsed = parseLoaderArgsSafe(loaderRef, undefined);
        }
        if (parsed.ok) {
          for (const t of evaluateLoaderTagsSafe(loaderRef, parsed.value)) {
            ctx.invalidatedTags.add(t);
          }
        }
      } else if (loader.acceptsZeroArgs === true) {
        for (const t of evaluateLoaderTagsSafe(loaderRef, undefined)) {
          ctx.invalidatedTags.add(t);
        }
      }
    }
  } else if (typeof target === 'function') {
    const tag = (target as (a?: unknown) => unknown)(args);
    if (typeof tag === 'string') {
      ctx.invalidatedTags.add(tag);
    }
  }
}

const EXECUTE_VALIDATED_SYMBOL = Symbol.for('reknew.executeValidated');

export function invokeValidatedLoader<TData = unknown>(
  loader: ((args: never) => Promise<TData>) | ((args: unknown) => Promise<TData>),
  validatedArgs: unknown,
): Promise<TData> {
  const exec = (loader as unknown as Record<symbol, unknown>)[EXECUTE_VALIDATED_SYMBOL] as
    | ((args: unknown) => Promise<TData>)
    | undefined;
  return typeof exec === 'function'
    ? exec(validatedArgs)
    : (loader as (args: unknown) => Promise<TData>)(validatedArgs);
}

export function invokeValidatedAction<TResult = unknown>(
  action: ((args: never) => Promise<TResult>) | ((args: unknown) => Promise<TResult>),
  validatedArgs: unknown,
): Promise<TResult> {
  const exec = (action as unknown as Record<symbol, unknown>)[EXECUTE_VALIDATED_SYMBOL] as
    | ((args: unknown) => Promise<TResult>)
    | undefined;
  return typeof exec === 'function'
    ? exec(validatedArgs)
    : (action as (args: unknown) => Promise<TResult>)(validatedArgs);
}

export function redirect(location: string, status = 302): RedirectEnvelope {
  return {
    $type: 'redirect',
    location,
    status,
  };
}

export function notFound(): NotFoundEnvelope {
  return {
    $type: 'notFound',
  };
}

export function serverLoader<TOutput, TData, TInput = TOutput>(
  handler: (args: TOutput) => Promise<TData> | TData,
  options: LoaderOptions<TOutput, TInput> & { id?: string },
): ServerLoader<TInput, TData, TOutput> {
  const id = options.id ?? `loader_${++loaderCounter}`;
  const scope = options.scope ?? 'private';

  const executeValidated = async (validatedArgs: TOutput): Promise<TData> => {
    const ctx = getRequestContext();

    if (ctx) {
      if (scope === 'private') {
        ctx.assertCanAccessPrivate(id);
      }

      const runInScope = () =>
        ctx.memoizeLoader(id, validatedArgs, async () => handler(validatedArgs));

      if (ctx.currentScope !== scope) {
        const subCtx: RequestContextData = {
          ...ctx,
          currentScope: scope,
        };
        return runWithRequestContext(subCtx, runInScope);
      }
      return runInScope();
    }

    return handler(validatedArgs);
  };

  const loaderFn = async (...callArgs: OptionalArgsTuple<TInput>): Promise<TData> => {
    const rawArgs = callArgs[0];
    const validatedArgs = (
      options.schema ? parseSchemaWithEmptyObjectFallback(options.schema, rawArgs) : rawArgs
    ) as TOutput;
    return executeValidated(validatedArgs);
  };

  Object.defineProperty(loaderFn, EXECUTE_VALIDATED_SYMBOL, {
    value: executeValidated,
    writable: false,
    enumerable: false,
  });

  Object.defineProperty(loaderFn, 'id', {
    value: id,
    writable: false,
    enumerable: true,
  });

  Object.defineProperty(loaderFn, 'scope', {
    value: scope,
    writable: false,
    enumerable: true,
  });

  Object.defineProperty(loaderFn, 'options', {
    value: options,
    writable: false,
    enumerable: true,
  });

  Object.defineProperty(loaderFn, 'acceptsZeroArgs', {
    value: handler.length === 0,
    writable: false,
    enumerable: true,
  });

  const clientProxy = __createLoaderProxy<TInput, TData>(id, {
    scope,
    staleTime: options.staleTime ?? 0,
    gcTime: options.gcTime ?? 300000,
    revalidateOnFocus: options.revalidateOnFocus ?? true,
  });

  Object.defineProperty(loaderFn, 'read', {
    value: (...args: OptionalArgsTuple<TInput>): TData => {
      return clientProxy.read(...args);
    },
    writable: false,
    enumerable: true,
  });

  serverLoadersById.set(id, loaderFn as unknown as ServerLoader<unknown, unknown>);

  return loaderFn as unknown as ServerLoader<TInput, TData, TOutput>;
}

export function serverAction<TOutput, TResult, TInput = TOutput>(
  handler: (args: TOutput) => Promise<TResult> | TResult,
  options?: ServerActionOptions<TOutput, TInput>,
): ServerAction<TInput, TResult, TOutput> {
  const id = options?.id ?? `action_${++actionCounter}`;

  const executeValidated = async (validatedArgs: TOutput): Promise<TResult> => {
    return await handler(validatedArgs);
  };

  const actionFn = async (...callArgs: OptionalArgsTuple<TInput>): Promise<TResult> => {
    const rawArgs = callArgs[0];
    const validatedArgs = (
      options?.schema ? parseSchemaWithEmptyObjectFallback(options.schema, rawArgs) : rawArgs
    ) as TOutput;
    return executeValidated(validatedArgs);
  };

  Object.defineProperty(actionFn, EXECUTE_VALIDATED_SYMBOL, {
    value: executeValidated,
    writable: false,
    enumerable: false,
  });

  Object.defineProperty(actionFn, 'id', {
    value: id,
    writable: false,
    enumerable: true,
  });

  Object.defineProperty(actionFn, 'schema', {
    value: options?.schema,
    writable: false,
    enumerable: true,
  });

  serverActionsById.set(id, actionFn as unknown as ServerAction<unknown, unknown>);

  return actionFn as unknown as ServerAction<TInput, TResult, TOutput>;
}
