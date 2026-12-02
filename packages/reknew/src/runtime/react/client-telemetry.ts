import type {
  DebugChunkLogGroup,
  DebugClientLogEvent,
  DebugLoaderLogEntry,
  DebugLoaderStatus,
} from '../../types';

export const loadedChunks = new Set<string>();

/**
 * Records chunk names into the set of loaded client chunks.
 */
export function recordLoadedChunks(chunks: string[]): void {
  for (const chunk of chunks) {
    if (chunk) {
      loadedChunks.add(chunk);
    }
  }
}

/**
 * Partitions chunks into HIT and MISS groups and records newly loaded chunks.
 */
export function partitionChunks(
  chunks: string[],
  missDurationMs = 0,
  options?: { recordLoaded?: boolean },
): DebugChunkLogGroup[] {
  const hit: string[] = [];
  const miss: string[] = [];

  for (const chunk of chunks) {
    if (loadedChunks.has(chunk)) {
      hit.push(chunk);
    } else {
      miss.push(chunk);
    }
  }

  const groups: DebugChunkLogGroup[] = [];
  if (hit.length > 0) {
    groups.push({
      status: 'HIT',
      names: hit,
      durationMs: 0.0,
    });
  }
  if (miss.length > 0) {
    groups.push({
      status: 'MISS',
      names: miss,
      durationMs: missDurationMs,
    });
    if (options?.recordLoaded !== false) {
      recordLoadedChunks(miss);
    }
  }

  return groups;
}

/**
 * Creates a debug loader entry from a loader definition and cache state.
 */
export function createLoaderDebugEntry(
  // biome-ignore lint/suspicious/noExplicitAny: Loader definition
  loader: any,
  resolvedArgs: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: Context with DataCache
  cacheContext?: any,
  statusOverride?: DebugLoaderStatus,
  durationMs?: number,
  waterfall?: boolean | 'unhoisted',
): DebugLoaderLogEntry {
  const scope = loader?.scope ?? loader?.options?.scope ?? 'public';
  const name = loader?.id ?? loader?.name ?? 'loader';
  const args =
    resolvedArgs && typeof resolvedArgs === 'object' && Object.keys(resolvedArgs).length > 0
      ? (resolvedArgs as Record<string, unknown>)
      : undefined;

  let status: DebugLoaderStatus = statusOverride ?? 'MISS';
  let ttlSeconds: number | undefined;
  let tags: string[] | undefined;
  let detectedWaterfall = waterfall;

  if (cacheContext?.cache?.getEntry) {
    const entry = cacheContext.cache.getEntry(loader, resolvedArgs);
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!statusOverride) {
      if (entry && entry.status === 'resolved') {
        const isStale = now >= (entry.staleAt ?? 0);
        status = isStale ? 'SWR' : 'HIT';
      } else {
        status = 'MISS';
      }
    }
    if (entry) {
      if (typeof entry.staleAt === 'number') {
        if (entry.staleAt === 0) {
          ttlSeconds = 0;
        } else if (entry.staleAt > 0) {
          ttlSeconds = Math.max(0, Math.ceil((entry.staleAt - now) / 1000));
        }
      }
      if (entry.tags && entry.tags.length > 0) {
        tags = entry.tags;
      }
    }
    if (!detectedWaterfall && cacheContext.cache.getMemoizedKey) {
      const key = cacheContext.cache.getMemoizedKey(loader?.id ?? name, resolvedArgs);
      if (cacheContext.cache.getUnhoistedKeys?.().has(key)) {
        detectedWaterfall = 'unhoisted';
      }
    }
  }

  return {
    scope: scope as 'public' | 'private',
    name,
    args,
    status,
    durationMs,
    ttlSeconds,
    tags,
    waterfall: detectedWaterfall,
  };
}

/**
 * Emits a client debug telemetry event to the Vite dev server over /_reknew/debug in DEV mode.
 */
export function emitClientDebugEvent(event: DebugClientLogEvent): void {
  if (
    typeof import.meta !== 'undefined' &&
    (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true
  ) {
    if (typeof fetch === 'function') {
      fetch('/_reknew/debug', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(event),
        keepalive: true,
      }).catch(() => {});
    }
  }
}
