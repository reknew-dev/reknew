import { isFullCacheKey } from '../runtime/cache/canonical-json';
import type { PlatformAdapter } from '../types';
import type { ServerMemoryCache } from './memory-cache';
import type { RequestContextData } from './request-context';

/** Flushes tags and loader keys recorded in RequestContext into the configured server cache and platform CDN. */
export async function flushContextInvalidations(
  ctx: Pick<RequestContextData, 'invalidatedTags' | 'invalidatedKeys'>,
  memoryCache: ServerMemoryCache | undefined,
  options?: { clearAfterFlush?: boolean; platform?: PlatformAdapter },
): Promise<{ invalidatedTags: string[]; invalidatedKeys: string[] }> {
  const invalidatedTags = Array.from(ctx.invalidatedTags);
  const invalidatedKeys = Array.from(ctx.invalidatedKeys);
  if (memoryCache) {
    if (invalidatedTags.length > 0) {
      await memoryCache.invalidateTags(invalidatedTags);
    }
    for (const key of invalidatedKeys) {
      if (isFullCacheKey(key)) {
        await memoryCache.delete(key);
      } else {
        await memoryCache.deleteByPrefix(`${key}:`);
      }
    }
    if (invalidatedKeys.length > 0) {
      const syntheticTags = invalidatedKeys.map((key) =>
        isFullCacheKey(key) ? `__rk_key:${key}` : `__rk_loader:${key}`,
      );
      await memoryCache.invalidateTags(syntheticTags);
    }
  }
  if (invalidatedTags.length > 0 && options?.platform?.purgeCdnTags) {
    await options.platform.purgeCdnTags(invalidatedTags);
  }
  if (options?.clearAfterFlush) {
    ctx.invalidatedTags.clear();
    ctx.invalidatedKeys.clear();
  }
  return { invalidatedTags, invalidatedKeys };
}
