import type React from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import type { ControlEnvelope, DataCache, DebugLoaderLogEntry, RouteManifest } from '../types';
import { createDataCache } from './cache/data-cache';
import {
  createLoaderDebugEntry,
  emitClientDebugEvent,
  recordLoadedChunks,
} from './react/client-telemetry';
import { DataCacheProvider } from './react/provider';
import { resolveLoaderArgs } from './react/router';
import { evalMatchedPreloadEntries } from './route-args';
import { setClientBuildId } from './version-skew';

declare global {
  interface Window {
    __REKNEW_Q__?: Array<[string, unknown]>;
    __REKNEW_PUSH__?: (key: string, value: unknown) => void;
    __REKNEW_BUILD_ID__?: string;
    __REKNEW_SHELL__?: boolean;
  }
}

export function isInitialNotFound(doc?: Document): boolean {
  const currentDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  const scriptEl = currentDoc?.getElementById('__REKNEW_CACHE__');
  if (!scriptEl?.textContent) {
    return false;
  }
  try {
    const payload = JSON.parse(scriptEl.textContent) as { __notFound?: unknown };
    return payload?.__notFound === true;
  } catch {
    return false;
  }
}

export function isExpectedShellAbortError(error: unknown, isShellHydration = false): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (
    message.includes('__REKNEW_SHELL_BOUNDARY__') ||
    message.includes('Switched to client rendering') ||
    message.includes('server rendering aborted')
  ) {
    return true;
  }
  if (
    isShellHydration &&
    (/Minified React error #419\b/i.test(message) || /react\.dev\/errors\/419\b/i.test(message))
  ) {
    return true;
  }
  return false;
}

function applyHydratedCacheValue(
  cache: DataCache,
  key: string,
  data: unknown,
  meta?: {
    etag?: string;
    tags?: string[];
    scope?: 'public' | 'private';
    serverRemainingTtlMs?: number;
    staleTime?: number;
  },
): void {
  if (data && typeof data === 'object' && '$type' in data) {
    const typed = data as { $type?: unknown; message?: unknown };
    if (typed.$type === 'error') {
      cache.setEntryError(
        key,
        new Error(typeof typed.message === 'string' ? typed.message : 'Loader error'),
      );
      return;
    }
    if (typed.$type === 'redirect' || typed.$type === 'notFound') {
      cache.setEphemeralControlEnvelope?.(key, data as ControlEnvelope);
      return;
    }
  }
  cache.setEntryData(key, data, {
    ...meta,
    hydrated: true,
  });
}

function applyCacheScriptElement(
  cache: DataCache,
  currentDoc: Document,
  currentWin?: Window,
): boolean {
  const scriptEl = currentDoc.getElementById('__REKNEW_CACHE__');
  if (!scriptEl?.textContent) {
    return false;
  }
  try {
    const payload = JSON.parse(scriptEl.textContent);
    if (payload && typeof payload === 'object') {
      if ('userScope' in payload && typeof payload.userScope === 'string') {
        cache.hydrateUserScope(payload.userScope);
      }
      if ('buildId' in payload && typeof payload.buildId === 'string') {
        setClientBuildId(payload.buildId);
        if (currentWin) {
          currentWin.__REKNEW_BUILD_ID__ = payload.buildId;
        }
      }
      const hasEntriesWrapper = 'entries' in payload;
      const entries = hasEntriesWrapper
        ? (payload.entries as Record<string, unknown>)
        : (payload as Record<string, unknown>);

      for (const [key, value] of Object.entries(entries)) {
        if (
          !hasEntriesWrapper &&
          (key === 'userScope' || key === 'buildId' || key === '__notFound')
        ) {
          continue;
        }
        if (value && typeof value === 'object' && 'data' in value) {
          const entry = value as {
            data: unknown;
            etag?: string;
            tags?: string[];
            scope?: 'public' | 'private';
            serverRemainingTtlMs?: number;
            serverStaleTime?: number;
            staleTime?: number;
          };
          applyHydratedCacheValue(cache, key, entry.data, {
            etag: entry.etag,
            tags: entry.tags,
            scope: entry.scope,
            serverRemainingTtlMs: entry.serverRemainingTtlMs ?? entry.serverStaleTime,
            staleTime: entry.staleTime,
          });
        } else {
          applyHydratedCacheValue(cache, key, value);
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Ingests initial cache data from the DOM and window streaming queues.
 */
export function ingestInitialCache(cache: DataCache, doc?: Document, win?: Window): void {
  const currentDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  const currentWin = win ?? (typeof window !== 'undefined' ? window : undefined);

  if (currentDoc) {
    const applied = applyCacheScriptElement(cache, currentDoc, currentWin);
    if (!applied && currentDoc.readyState === 'loading') {
      currentDoc.addEventListener(
        'DOMContentLoaded',
        () => {
          applyCacheScriptElement(cache, currentDoc, currentWin);
        },
        { once: true },
      );
    }
  }

  if (currentWin) {
    const applyPushEntry = (key: string, val: unknown) => {
      if (key === '__reknew_stream_end__') {
        if (currentWin) {
          currentWin.__REKNEW_SHELL__ = false;
        }
        cache.setSuspendOnMissing(false, { flushPending: true });
        return;
      }
      if (key === '__reknew_userScope__' && typeof val === 'string') {
        cache.hydrateUserScope(val);
        return;
      }
      if (val && typeof val === 'object' && 'data' in val) {
        const entry = val as {
          data: unknown;
          etag?: string;
          tags?: string[];
          scope?: 'public' | 'private';
          serverRemainingTtlMs?: number;
          serverStaleTime?: number;
          staleTime?: number;
        };
        applyHydratedCacheValue(cache, key, entry.data, {
          etag: entry.etag,
          tags: entry.tags,
          scope: entry.scope,
          serverRemainingTtlMs: entry.serverRemainingTtlMs ?? entry.serverStaleTime,
          staleTime: entry.staleTime,
        });
      } else {
        applyHydratedCacheValue(cache, key, val);
      }
    };

    const queue = currentWin.__REKNEW_Q__;
    if (Array.isArray(queue)) {
      for (const [key, val] of queue) {
        applyPushEntry(key, val);
      }
      queue.length = 0;
    }

    currentWin.__REKNEW_PUSH__ = applyPushEntry;
  }
}

export interface HydrateClientOptions {
  rootElement?: HTMLElement | null;
  element?: React.ReactNode;
  cache?: DataCache;
  manifest?: RouteManifest;
  pathname?: string;
  suspendOnMissing?: boolean;
}

/**
 * Hydrates the client application with synchronous cache ingestion and streaming queue binding.
 */
export function hydrateClient(options: HydrateClientOptions = {}): {
  cache: DataCache;
  root?: Root;
} {
  const startTime = typeof performance !== 'undefined' ? performance.now() : 0;
  const cache =
    options.cache ??
    createDataCache({
      suspendOnMissing: options.suspendOnMissing,
    });
  if (options.suspendOnMissing !== undefined) {
    cache.setSuspendOnMissing(options.suspendOnMissing);
  }
  const isShellHydration = typeof window !== 'undefined' && window.__REKNEW_SHELL__ === true;
  ingestInitialCache(cache);
  if (
    options.suspendOnMissing === undefined &&
    typeof window !== 'undefined' &&
    window.__REKNEW_SHELL__ === true
  ) {
    if (typeof document !== 'undefined' && document.readyState !== 'loading') {
      window.__REKNEW_SHELL__ = false;
    } else {
      cache.setSuspendOnMissing(true);
      if (typeof document !== 'undefined') {
        document.addEventListener(
          'DOMContentLoaded',
          () => {
            if (window.__REKNEW_SHELL__) {
              window.__REKNEW_SHELL__ = false;
              cache.setSuspendOnMissing(false, { flushPending: true });
            }
          },
          { once: true },
        );
      }
    }
  }

  const container =
    options.rootElement ??
    (typeof document !== 'undefined' ? document.getElementById('root') : null);

  if (!container || !options.element) {
    return { cache };
  }

  const pathname =
    options.pathname ??
    (typeof window !== 'undefined' && window.location?.pathname ? window.location.pathname : '/');
  const searchParams =
    typeof window !== 'undefined' && window.location?.search
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();

  const matched = options.manifest ? options.manifest.match(pathname) : null;

  if (
    matched &&
    (matched.loaders || typeof matched.preloadLoaders === 'function') &&
    cache.trackHoistedKeys
  ) {
    const hoistedKeys: string[] = [];
    if (matched.loaders) {
      for (const loader of matched.loaders) {
        const resolvedArgs = resolveLoaderArgs(loader, matched.params, searchParams);
        hoistedKeys.push(cache.getMemoizedKey(loader.id, resolvedArgs));
      }
    }
    for (const item of evalMatchedPreloadEntries(matched, searchParams)) {
      hoistedKeys.push(cache.getMemoizedKey(item.loader.id, item.args));
    }
    if (hoistedKeys.length > 0) {
      cache.trackHoistedKeys(hoistedKeys);
    }
  }

  const root = hydrateRoot(
    container,
    <DataCacheProvider cache={cache}>{options.element}</DataCacheProvider>,
    {
      onRecoverableError(error) {
        if (isExpectedShellAbortError(error, isShellHydration)) {
          return;
        }
        if (typeof reportError === 'function') {
          reportError(error);
        } else {
          console.error(error);
        }
      },
    },
  );

  const durationMs = typeof performance !== 'undefined' ? performance.now() - startTime : 0;

  if (
    typeof import.meta !== 'undefined' &&
    (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true
  ) {
    const chunkNames = matched?.chunks ?? [];
    recordLoadedChunks(chunkNames);

    const cachedLoaders: DebugLoaderLogEntry[] = [];
    if (matched?.loaders) {
      for (const loader of matched.loaders) {
        const resolvedArgs = resolveLoaderArgs(loader, matched.params, searchParams);
        cachedLoaders.push(createLoaderDebugEntry(loader, resolvedArgs, { cache }, 'CACHED'));
      }
    }

    emitClientDebugEvent({
      kind: 'client',
      type: 'Hydrate',
      path: pathname,
      durationMs,
      chunks:
        chunkNames.length > 0
          ? [{ status: 'CACHED', names: chunkNames, durationMs: 0.0 }]
          : undefined,
      loaders: cachedLoaders.length > 0 ? cachedLoaders : undefined,
    });
  }

  return { cache, root };
}
