import {
  assertJsonSerializable,
  canonicalJson,
  isFullCacheKey,
  normalizeLoaderData,
} from '../../runtime/cache/canonical-json';
import type {
  DebugActionLogEvent,
  DebugLoaderLogEntry,
  DebugLogEvent,
  ReknewDebugOptions,
} from '../../types';
import { createDebugLogger } from '../debug-logger';
import { generateWeakEtag } from '../etag';
import { invokeValidatedAction, invokeValidatedLoader, type ServerAction } from '../loader-action';
import {
  buildLoaderCacheKey,
  evaluateLoaderTagsSafe,
  parseLoaderArgsSafe,
  parseSchemaWithEmptyObjectFallback,
} from '../loader-key';
import type { ServerMemoryCache } from '../memory-cache';
import { readBytesWithLimit, readTextWithLimit } from '../read-body';
import {
  createRequestContext,
  getRequestContext,
  mergeContextResponseHeaders,
  type RequestContextOptions,
  runWithRequestContext,
} from '../request-context';
import { createRevisionToken } from '../revision-token';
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
  debug?: boolean | ReknewDebugOptions;
  onLog?: (event: DebugLogEvent) => void;
  secrets?: [string, ...string[]];
  /** Maximum request body size in bytes before returning 413 Payload Too Large. Default: 1048576 (1MB). */
  maxBodyBytes?: number;
  /** Optional hook invoked after action execution to resolve updated userScope and contextInit for post-action refetches and revision tokens. */
  resolvePostActionContext?: (
    request: Request,
    actionResult: unknown,
  ) =>
    | Promise<{ userScope?: string; contextInit?: RequestContextOptions }>
    | { userScope?: string; contextInit?: RequestContextOptions };
}

export async function handleAction(
  request: Request,
  options: ActionHandlerOptions,
): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  if (request.headers.get('x-reknew-request') !== '1') {
    return new Response('Forbidden: Missing X-Reknew-Request header', {
      status: 403,
    });
  }

  const origin = request.headers.get('origin');
  const expectedHost = request.headers.get('host') ?? new URL(request.url).host;
  if (origin && expectedHost) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== expectedHost) {
        return new Response('Forbidden: Origin mismatch', { status: 403 });
      }
    } catch {
      return new Response('Forbidden: Invalid Origin', { status: 403 });
    }
  }

  const url = new URL(request.url);
  const match = url.pathname.match(/\/action\/([^/?#]+)$/);
  if (!match?.[1]) {
    return new Response('Not Found', { status: 404 });
  }

  let actionId: string;
  try {
    actionId = decodeURIComponent(match[1]);
  } catch {
    return new Response('Invalid URI encoding', { status: 400 });
  }
  const action = Object.hasOwn(options.actions, actionId) ? options.actions[actionId] : undefined;
  if (!action) {
    return new Response('Action not found', { status: 404 });
  }

  const clientBuildId = url.searchParams.get('v') ?? request.headers.get('x-build-id');
  const isReloadRequired =
    options.buildId !== undefined && clientBuildId !== null && clientBuildId !== options.buildId;

  const maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
  const contentType = request.headers.get('content-type') ?? '';
  const isMultipart = contentType.toLowerCase().includes('multipart/form-data');

  let payload: {
    args?: unknown;
    activeLoaders?: Array<{ loaderId: string; args: unknown }>;
  };

  if (isMultipart) {
    const bytesRead = await readBytesWithLimit(request, maxBodyBytes);
    if (!bytesRead.ok) {
      return new Response('Payload Too Large', { status: 413 });
    }
    let formData: FormData;
    try {
      formData = await new Response(bytesRead.bytes as BodyInit, {
        headers: { 'content-type': contentType },
      }).formData();
    } catch {
      return new Response('Invalid multipart/form-data payload', { status: 400 });
    }
    const rawActiveLoaders = formData.get('__reknew_activeLoaders__');
    let activeLoaders: Array<{ loaderId: string; args: unknown }> | undefined;
    if (typeof rawActiveLoaders === 'string') {
      try {
        activeLoaders = JSON.parse(rawActiveLoaders) as Array<{ loaderId: string; args: unknown }>;
      } catch {
        return new Response('Invalid __reknew_activeLoaders__ JSON', { status: 400 });
      }
      formData.delete('__reknew_activeLoaders__');
    }
    payload = { args: formData, activeLoaders };
  } else {
    const bodyRead = await readTextWithLimit(request, maxBodyBytes);
    if (!bodyRead.ok) {
      return new Response('Payload Too Large', { status: 413 });
    }
    try {
      payload = JSON.parse(bodyRead.text);
    } catch {
      return new Response('Invalid JSON payload', { status: 400 });
    }
  }

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return new Response('Invalid payload format', { status: 400 });
  }

  if (payload.activeLoaders !== undefined && !Array.isArray(payload.activeLoaders)) {
    return new Response('activeLoaders must be an array', { status: 400 });
  }

  if (payload.activeLoaders && payload.activeLoaders.length > 10) {
    return new Response('activeLoaders exceeds maximum limit of 10', {
      status: 400,
    });
  }

  if (payload.activeLoaders) {
    for (const active of payload.activeLoaders) {
      if (
        !active ||
        typeof active !== 'object' ||
        Array.isArray(active) ||
        typeof active.loaderId !== 'string' ||
        active.loaderId.length === 0
      ) {
        return new Response('Invalid activeLoaders item', { status: 400 });
      }
    }
  }

  let validatedActionArgs = payload.args;
  if (action.schema) {
    try {
      validatedActionArgs = parseSchemaWithEmptyObjectFallback(action.schema, payload.args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Schema validation failed: ${message}`, {
        status: 400,
      });
    }
  }

  const activeParentCtx = getRequestContext();
  const inheritedPrivateCtx =
    activeParentCtx && activeParentCtx.currentScope !== 'public' ? activeParentCtx : undefined;
  const ctx = createRequestContext({
    ...options.contextInit,
    requestId: options.contextInit?.requestId ?? inheritedPrivateCtx?.requestId,
    locals: options.contextInit?.locals ?? inheritedPrivateCtx?.getLocalsMap?.(),
    currentScope: 'private',
  });

  const actionStartTime = performance.now();
  const actionResult = await runWithRequestContext(ctx, () =>
    invokeValidatedAction(action, validatedActionArgs),
  );
  const actionDurationMs = performance.now() - actionStartTime;
  if (typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production') {
    assertJsonSerializable(actionResult, 'actionResult');
  }

  const postActionCtx = options.resolvePostActionContext
    ? await options.resolvePostActionContext(request, actionResult)
    : undefined;
  const effectiveUserScope = postActionCtx?.userScope ?? options.userScope ?? 'guest';
  const effectiveContextInit = postActionCtx?.contextInit ?? options.contextInit;

  const invalidatedTags = Array.from(ctx.invalidatedTags);
  const invalidatedKeys = Array.from(ctx.invalidatedKeys);

  if (options.memoryCache) {
    if (invalidatedTags.length > 0) {
      await options.memoryCache.invalidateTags(invalidatedTags);
    }
    for (const key of invalidatedKeys) {
      if (isFullCacheKey(key)) {
        await options.memoryCache.delete(key);
      } else {
        await options.memoryCache.deleteByPrefix(`${key}:`);
      }
    }
    if (invalidatedKeys.length > 0) {
      const syntheticTags = invalidatedKeys.map((key) =>
        isFullCacheKey(key) ? `__rk_key:${key}` : `__rk_loader:${key}`,
      );
      await options.memoryCache.invalidateTags(syntheticTags);
    }
  }

  const updatedLoaders: Record<
    string,
    {
      data: unknown;
      etag: string;
      tags: string[];
      scope: 'public' | 'private';
      staleTime?: number;
      serverStaleTime?: number;
    }
  > = {};
  const debugLoaderEntries: DebugLoaderLogEntry[] = [];

  if ((invalidatedTags.length > 0 || invalidatedKeys.length > 0) && options.loaders) {
    const privateRefetchCtx = createRequestContext({
      ...effectiveContextInit,
      requestId: effectiveContextInit?.requestId ?? inheritedPrivateCtx?.requestId,
      locals: effectiveContextInit?.locals ?? inheritedPrivateCtx?.getLocalsMap?.(),
      currentScope: 'private',
    });
    const isControlEnvelope = (value: unknown): boolean => {
      if (typeof value !== 'object' || value === null) {
        return false;
      }
      const envelopeType = (value as Record<string, unknown>).$type;
      return envelopeType === 'redirect' || envelopeType === 'notFound' || envelopeType === 'error';
    };
    const tagSet = new Set(invalidatedTags);
    const keySet = new Set(invalidatedKeys);
    const scheduledKeys = new Set<string>();
    const scheduledValidatedKeys = new Set<string>();
    const matchedTasks: Array<{
      key: string;
      loader: AnyServerLoader;
      loaderArgs: unknown;
      tags: string[];
    }> = [];

    const scheduleTask = (
      loader: AnyServerLoader,
      loaderArgs: unknown,
      tags: string[],
      rawArgs: unknown = loaderArgs,
    ): void => {
      if (matchedTasks.length >= 10) {
        return;
      }
      const key = buildLoaderCacheKey(loader.id, rawArgs);
      if (scheduledKeys.has(key)) {
        return;
      }
      scheduledKeys.add(key);
      scheduledValidatedKeys.add(buildLoaderCacheKey(loader.id, loaderArgs));
      matchedTasks.push({ key, loader, loaderArgs, tags });
    };

    const runMatchedLoader = async (task: {
      key: string;
      loader: AnyServerLoader;
      loaderArgs: unknown;
      tags: string[];
    }): Promise<void> => {
      const { key, loader, loaderArgs, tags } = task;
      const loaderScope: 'public' | 'private' =
        (loader.scope ?? (loader.options as { scope?: 'public' | 'private' })?.scope) === 'public'
          ? 'public'
          : 'private';
      const loaderCtx =
        loaderScope === 'public'
          ? createRequestContext({
              ...effectiveContextInit,
              locals: undefined,
              currentScope: 'public',
            })
          : privateRefetchCtx;
      const loaderStart = performance.now();
      const rawData = await runWithRequestContext(loaderCtx, () =>
        invokeValidatedLoader(loader, loaderArgs),
      );
      const loaderDurationMs = performance.now() - loaderStart;
      if (isControlEnvelope(rawData)) {
        return;
      }
      const data = normalizeLoaderData(rawData);
      const etag = generateWeakEtag(canonicalJson(data));
      const staleTime = loader.options?.staleTime;
      const serverStaleTime =
        loaderScope === 'public'
          ? (loader.options as { serverStaleTime?: number })?.serverStaleTime
          : undefined;

      if (loaderScope === 'public' && options.memoryCache) {
        const effectiveServerStaleTime = serverStaleTime ?? 300_000;
        if (effectiveServerStaleTime > 0) {
          const serverCacheKey = `${loader.id}:${canonicalJson(loaderArgs)}`;
          await options.memoryCache.set(serverCacheKey, {
            jsonPayload: JSON.stringify({
              data,
              etag,
              tags,
              serverStaleTime: effectiveServerStaleTime,
            }),
            etag,
            tags,
            createdAt: Date.now(),
            ttlMs: effectiveServerStaleTime,
          });
        }
      }

      updatedLoaders[key] = {
        data,
        etag,
        tags,
        scope: loaderScope,
        ...(staleTime !== undefined ? { staleTime } : {}),
        ...(serverStaleTime !== undefined ? { serverStaleTime } : {}),
      };

      const rawTtlMs = loaderScope === 'public' ? (serverStaleTime ?? 300_000) : staleTime;
      debugLoaderEntries.push({
        scope: loaderScope,
        name: loader.id || loader.name || 'loader',
        args: loaderArgs as Record<string, unknown>,
        status: 'MISS',
        durationMs: loaderDurationMs,
        ttlSeconds: rawTtlMs !== undefined ? Math.max(0, Math.round(rawTtlMs / 1000)) : undefined,
        tags,
      });
    };

    if (payload.activeLoaders && payload.activeLoaders.length > 0) {
      for (const active of payload.activeLoaders) {
        const loader: AnyServerLoader | undefined = Object.hasOwn(options.loaders, active.loaderId)
          ? options.loaders[active.loaderId]
          : undefined;
        if (!loader) {
          continue;
        }

        const parsed = parseLoaderArgsSafe(loader, active.args);
        if (!parsed.ok) {
          continue;
        }
        const loaderArgs = parsed.value;
        const tags = evaluateLoaderTagsSafe(loader, loaderArgs);

        const responseKey = buildLoaderCacheKey(loader.id, active.args);
        const validatedKey = buildLoaderCacheKey(loader.id, loaderArgs);
        if (
          tags.some((tag: string) => tagSet.has(tag)) ||
          keySet.has(responseKey) ||
          keySet.has(validatedKey) ||
          keySet.has(loader.id)
        ) {
          scheduleTask(loader, loaderArgs, tags, active.args);
        }
      }
    }

    for (const loader of Object.values(options.loaders)) {
      if (matchedTasks.length >= 10) {
        break;
      }
      if (!loader.options.cacheTag && keySet.size === 0) {
        continue;
      }

      let defaultArgs: unknown = {};
      if (loader.options.schema) {
        const parsedDefault = parseLoaderArgsSafe(loader, {});
        if (parsedDefault.ok) {
          defaultArgs = parsedDefault.value;
        } else {
          if (!loader.acceptsZeroArgs) {
            continue;
          }
          const parsedUndefined = parseLoaderArgsSafe(loader, undefined);
          if (!parsedUndefined.ok) {
            continue;
          }
          defaultArgs = parsedUndefined.value;
        }
      } else if (!loader.acceptsZeroArgs) {
        continue;
      }

      const defaultKey = buildLoaderCacheKey(loader.id, defaultArgs);
      if (scheduledKeys.has(defaultKey) || scheduledValidatedKeys.has(defaultKey)) {
        continue;
      }

      const tags = evaluateLoaderTagsSafe(loader, defaultArgs);

      if (
        tags.some((tag: string) => tagSet.has(tag)) ||
        keySet.has(defaultKey) ||
        keySet.has(loader.id)
      ) {
        scheduleTask(loader, defaultArgs, tags);
      }
    }

    if (matchedTasks.length > 0) {
      await Promise.allSettled(matchedTasks.map((task) => runMatchedLoader(task)));
    }
  }

  const debugEvent: DebugActionLogEvent = {
    kind: 'action',
    name: action.id,
    args: (validatedActionArgs ?? payload.args) as Record<string, unknown> | undefined,
    durationMs: actionDurationMs,
    invalidate: invalidatedTags.length > 0 ? invalidatedTags : undefined,
    loaders: debugLoaderEntries.length > 0 ? debugLoaderEntries : undefined,
  };

  if (options.onLog) {
    options.onLog(debugEvent);
  } else if (options.debug) {
    const logger = createDebugLogger({ debug: options.debug });
    logger.log(debugEvent);
  }

  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'private, no-store');
  if (isReloadRequired) {
    headers.set('X-Reload-Required', 'true');
  }

  let rev: string | undefined;
  if (invalidatedTags.length > 0 && options.secrets && options.secrets.length > 0) {
    const primarySecret = options.secrets[0];
    if (primarySecret) {
      rev = await createRevisionToken({
        secret: primarySecret,
        invalidatedTags,
        userScope: effectiveUserScope,
      });
    }
  }

  const responseBody = JSON.stringify({
    userScope: effectiveUserScope,
    actionResult,
    updatedLoaders,
    invalidatedTags,
    ...(invalidatedKeys.length > 0 ? { invalidatedKeys } : {}),
    rev,
  });

  mergeContextResponseHeaders(headers, ctx);

  return new Response(responseBody, {
    status: 200,
    headers,
  });
}
