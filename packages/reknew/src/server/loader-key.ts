import { canonicalJson } from '../runtime/cache/canonical-json';
import type { AnyServerLoader } from './handlers/public-loader';

export function parseSchemaWithEmptyObjectFallback<TOutput>(
  schema: { parse(data: unknown): TOutput },
  raw: unknown,
): TOutput {
  if (raw === undefined) {
    try {
      return schema.parse(undefined);
    } catch {
      return schema.parse({});
    }
  }
  return schema.parse(raw);
}

export function parseLoaderArgsSafe(
  loader: Partial<Pick<AnyServerLoader, 'options'>>,
  rawArgs: unknown,
): { ok: boolean; value: unknown } {
  const schema = loader.options?.schema;
  if (!schema) {
    return { ok: true, value: rawArgs };
  }
  try {
    return { ok: true, value: parseSchemaWithEmptyObjectFallback(schema, rawArgs) };
  } catch {
    return { ok: false, value: rawArgs };
  }
}

export function buildLoaderCacheKey(loaderId: string, args: unknown): string {
  return `${loaderId}:${canonicalJson(args)}`;
}

export function evaluateLoaderTagsSafe(
  loader: Partial<Pick<AnyServerLoader, 'options'>>,
  validatedArgs: unknown,
): string[] {
  if (typeof loader.options?.cacheTag !== 'function') {
    return [];
  }
  try {
    const tags = loader.options.cacheTag(validatedArgs);
    return Array.isArray(tags)
      ? (tags as unknown[]).filter((t): t is string => typeof t === 'string')
      : [];
  } catch {
    return [];
  }
}
