import { canonicalJson, normalizeLoaderData } from '../../runtime/cache/canonical-json';
import { generateWeakEtag, matchesIfNoneMatch } from '../etag';
import { invokeValidatedLoader } from '../loader-action';
import { parseSchemaWithEmptyObjectFallback } from '../loader-key';
import { readTextWithLimit } from '../read-body';
import {
  createRequestContext,
  getRequestContext,
  mergeContextResponseHeaders,
  type RequestContextOptions,
  runWithRequestContext,
} from '../request-context';
import type { AnyServerLoader } from './public-loader';

export interface PrivateBatchHandlerOptions {
  loaders: Record<string, AnyServerLoader>;
  buildId?: string;
  userScope?: string;
  contextInit?: RequestContextOptions;
}

function isControlEnvelope(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const envelopeType = (value as Record<string, unknown>).$type;
  return envelopeType === 'redirect' || envelopeType === 'notFound' || envelopeType === 'error';
}

export async function handlePrivateBatch(
  request: Request,
  options: PrivateBatchHandlerOptions,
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
  const clientBuildId = url.searchParams.get('v') ?? request.headers.get('x-build-id');
  const isReloadRequired =
    options.buildId !== undefined && clientBuildId !== null && clientBuildId !== options.buildId;

  const bodyRead = await readTextWithLimit(request, 65536);
  if (!bodyRead.ok) {
    return new Response('Payload Too Large', { status: 413 });
  }
  const rawBody = bodyRead.text;

  let payload: {
    loaders?: Array<{ loaderId: string; args: unknown; etag?: string }>;
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response('Invalid JSON payload', { status: 400 });
  }

  if (!payload || !Array.isArray(payload.loaders)) {
    return new Response('Invalid batch format', { status: 400 });
  }

  if (payload.loaders.length > 25) {
    return new Response('Too many loaders in batch (max 25)', { status: 400 });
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

  const notModified: string[] = [];
  const updated: Record<string, { data: unknown; etag: string; tags: string[] }> = {};
  const errors: Record<string, { message: string }> = {};

  await Promise.all(
    payload.loaders.map(async (item) => {
      if (!item || typeof item !== 'object' || typeof item.loaderId !== 'string') {
        return;
      }

      const responseKey = `${item.loaderId}:${canonicalJson(item.args)}`;
      const loader = Object.hasOwn(options.loaders, item.loaderId)
        ? options.loaders[item.loaderId]
        : undefined;
      if (!loader) {
        return;
      }

      if (loader.scope === 'public') {
        errors[responseKey] = {
          message: 'Public loaders cannot be requested via private-batch.',
        };
        return;
      }

      let validatedArgs = item.args;
      if (loader.options.schema) {
        try {
          validatedArgs = parseSchemaWithEmptyObjectFallback(loader.options.schema, item.args);
        } catch (err) {
          errors[responseKey] = {
            message: `Schema validation failed: ${err instanceof Error ? err.message : String(err)}`,
          };
          return;
        }
      }

      try {
        const rawData = await runWithRequestContext(ctx, () =>
          invokeValidatedLoader(loader, validatedArgs),
        );
        const data = normalizeLoaderData(rawData);
        if (isControlEnvelope(rawData)) {
          updated[responseKey] = { data, etag: '', tags: [] };
          return;
        }

        const etag = generateWeakEtag(canonicalJson(data));
        const tags = loader.options.cacheTag ? loader.options.cacheTag(validatedArgs) : [];

        if (
          typeof item.etag === 'string' &&
          item.etag.length > 0 &&
          matchesIfNoneMatch(item.etag, etag)
        ) {
          notModified.push(responseKey);
        } else {
          updated[responseKey] = { data, etag, tags };
        }
      } catch (err) {
        if (isControlEnvelope(err)) {
          updated[responseKey] = { data: normalizeLoaderData(err), etag: '', tags: [] };
          return;
        }
        const isProd = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
        errors[responseKey] = {
          message: isProd
            ? 'Internal Server Error'
            : err instanceof Error
              ? err.message
              : String(err),
        };
      }
    }),
  );

  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'private, no-store');
  if (isReloadRequired) {
    headers.set('X-Reload-Required', 'true');
  }
  mergeContextResponseHeaders(headers, ctx);

  const userScope = options.userScope ?? 'guest';
  const responseBody = JSON.stringify({
    userScope,
    notModified,
    updated,
    ...(Object.keys(errors).length > 0 ? { errors } : {}),
  });

  return new Response(responseBody, {
    status: 200,
    headers,
  });
}
