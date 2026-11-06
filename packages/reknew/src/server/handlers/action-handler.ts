import { canonicalJson, normalizeLoaderData } from '../../runtime/cache/canonical-json';
import { generateWeakEtag } from '../etag';
import type { ServerAction } from '../loader-action';
import type { ServerMemoryCache } from '../memory-cache';
import {
  createRequestContext,
  type RequestContextOptions,
  runWithRequestContext,
} from '../request-context';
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
  const host =
    request.headers.get('host') ??
    request.headers.get('x-forwarded-host') ??
    new URL(request.url).host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) {
        return new Response('Forbidden: Origin mismatch', { status: 403 });
      }
    } catch {
      return new Response('Forbidden: Invalid Origin', { status: 403 });
    }
  }

  const url = new URL(request.url);
  const match = url.pathname.match(/\/action\/([^/?#]+)/);
  if (!match?.[1]) {
    return new Response('Not Found', { status: 404 });
  }

  const actionId = match[1];
  const action = options.actions[actionId];
  if (!action) {
    return new Response('Action not found', { status: 404 });
  }

  const clientBuildId = url.searchParams.get('v') ?? request.headers.get('x-build-id');
  const isReloadRequired =
    options.buildId !== undefined && clientBuildId !== null && clientBuildId !== options.buildId;

  const rawBody = await request.text();
  let payload: {
    args?: unknown;
    activeLoaders?: Array<{ loaderId: string; args: unknown }>;
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response('Invalid JSON payload', { status: 400 });
  }

  if (payload.activeLoaders && payload.activeLoaders.length > 10) {
    return new Response('activeLoaders exceeds maximum limit of 10', {
      status: 400,
    });
  }

  let validatedActionArgs = payload.args;
  if (action.schema) {
    try {
      validatedActionArgs = action.schema.parse(payload.args);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Schema validation failed: ${message}`, {
        status: 400,
      });
    }
  }

  const ctx = createRequestContext({
    ...options.contextInit,
    currentScope: 'private',
  });

  const actionResult = await runWithRequestContext(ctx, () => action(validatedActionArgs));

  const invalidatedTags = Array.from(ctx.invalidatedTags);

  if (invalidatedTags.length > 0 && options.memoryCache) {
    await options.memoryCache.invalidateTags(invalidatedTags);
  }

  const updatedLoaders: Record<string, { data: unknown; etag: string; tags: string[] }> = {};

  if (
    invalidatedTags.length > 0 &&
    payload.activeLoaders &&
    payload.activeLoaders.length > 0 &&
    options.loaders
  ) {
    const tagSet = new Set(invalidatedTags);

    for (const active of payload.activeLoaders) {
      const loader: AnyServerLoader | undefined = options.loaders[active.loaderId];
      if (!loader) {
        continue;
      }

      let loaderArgs = active.args;
      if (loader.options.schema) {
        try {
          loaderArgs = loader.options.schema.parse(active.args);
        } catch {
          continue;
        }
      }

      const tags: string[] = loader.options.cacheTag ? loader.options.cacheTag(loaderArgs) : [];
      const isMatched = tags.some((tag: string) => tagSet.has(tag));

      if (isMatched) {
        const rawData = await runWithRequestContext(ctx, () => loader(loaderArgs));
        const data = normalizeLoaderData(rawData);
        const etag = generateWeakEtag(canonicalJson(data));
        const key = `${loader.id}:${canonicalJson(loaderArgs)}`;
        updatedLoaders[key] = { data, etag, tags };
      }
    }
  }

  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'private, no-store');
  if (isReloadRequired) {
    headers.set('X-Reload-Required', 'true');
  }

  const userScope = options.userScope ?? 'guest';
  const responseBody = JSON.stringify({
    userScope,
    actionResult,
    updatedLoaders,
    invalidatedTags,
  });

  return new Response(responseBody, {
    status: 200,
    headers,
  });
}
