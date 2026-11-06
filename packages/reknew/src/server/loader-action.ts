import { canonicalJson } from '../runtime/cache/canonical-json';
import { __createLoaderProxy } from '../runtime/react/use-loader-data';
import type { CacheTag, LoaderOptions, NotFoundEnvelope, RedirectEnvelope, Schema } from '../types';
import {
  getRequestContext,
  type RequestContextData,
  runWithRequestContext,
} from './request-context';

export interface ServerLoader<TArgs = unknown, TData = unknown> {
  (args: TArgs): Promise<TData>;
  readonly id: string;
  readonly scope: 'public' | 'private';
  readonly options: LoaderOptions<TArgs>;
  read(args: TArgs): TData;
}

export interface ServerActionOptions<TArgs = unknown> {
  id?: string;
  schema?: Schema<TArgs>;
}

export interface ServerAction<TArgs = unknown, TResult = unknown> {
  (args: TArgs): Promise<TResult>;
  readonly id: string;
  readonly schema?: Schema<TArgs>;
}

let loaderCounter = 0;
let actionCounter = 0;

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
  } else if (typeof target === 'function') {
    const tag = (target as (a?: unknown) => unknown)(args);
    if (typeof tag === 'string') {
      ctx.invalidatedTags.add(tag);
    }
  } else if (target && typeof target === 'object' && 'id' in target) {
    const loader = target as { id: string };
    const key = args !== undefined ? `${loader.id}:${canonicalJson(args)}` : loader.id;
    ctx.invalidatedTags.add(key);
  }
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

export function serverLoader<TArgs, TData>(
  handler: (args: TArgs) => Promise<TData> | TData,
  options: LoaderOptions<TArgs> & { id?: string },
): ServerLoader<TArgs, TData> {
  const id = options.id ?? `loader_${++loaderCounter}`;
  const scope = options.scope ?? 'private';

  const loaderFn = async (args: TArgs): Promise<TData> => {
    const validatedArgs = options.schema ? options.schema.parse(args) : args;
    const ctx = getRequestContext();

    if (ctx) {
      if (scope === 'private') {
        ctx.assertCanAccessPrivate(id);
      }

      return ctx.memoizeLoader(id, validatedArgs, () => {
        if (ctx.currentScope !== scope) {
          const subCtx: RequestContextData = {
            ...ctx,
            currentScope: scope,
          };
          return runWithRequestContext(subCtx, () => handler(validatedArgs));
        }
        return Promise.resolve(handler(validatedArgs));
      });
    }

    return handler(validatedArgs);
  };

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

  Object.defineProperty(loaderFn, 'read', {
    value: (args: TArgs): TData => {
      const proxy = __createLoaderProxy<TArgs, TData>(id, {
        scope,
        staleTime: options.staleTime ?? 0,
        gcTime: options.gcTime ?? 300000,
        revalidateOnFocus: options.revalidateOnFocus ?? true,
      });
      return proxy.read(args);
    },
    writable: false,
    enumerable: true,
  });

  return loaderFn as unknown as ServerLoader<TArgs, TData>;
}

export function serverAction<TArgs, TResult>(
  handler: (args: TArgs) => Promise<TResult> | TResult,
  options?: ServerActionOptions<TArgs>,
): ServerAction<TArgs, TResult> {
  const id = options?.id ?? `action_${++actionCounter}`;

  const actionFn = async (args: TArgs): Promise<TResult> => {
    const validatedArgs = options?.schema ? options.schema.parse(args) : args;
    return await handler(validatedArgs);
  };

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

  return actionFn as unknown as ServerAction<TArgs, TResult>;
}
