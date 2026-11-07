import type React from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import type { DataCache } from '../types';
import { createDataCache } from './cache/data-cache';
import { DataCacheProvider } from './react/provider';

declare global {
  interface Window {
    __REKNEW_Q__?: Array<[string, unknown]>;
    __REKNEW_PUSH__?: (key: string, value: unknown) => void;
  }
}

/**
 * Ingests initial cache data from the DOM and window streaming queues.
 */
export function ingestInitialCache(cache: DataCache, doc?: Document, win?: Window): void {
  const currentDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  const currentWin = win ?? (typeof window !== 'undefined' ? window : undefined);

  if (currentDoc) {
    const scriptEl = currentDoc.getElementById('__REKNEW_CACHE__');
    if (scriptEl?.textContent) {
      try {
        const payload = JSON.parse(scriptEl.textContent);
        if (payload && typeof payload === 'object') {
          if ('userScope' in payload && typeof payload.userScope === 'string') {
            cache.setUserScope(payload.userScope);
          }
          const entries =
            'entries' in payload
              ? (payload.entries as Record<string, unknown>)
              : (payload as Record<string, unknown>);

          for (const [key, value] of Object.entries(entries)) {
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
              cache.setEntryData(key, entry.data, {
                etag: entry.etag,
                tags: entry.tags,
                scope: entry.scope,
                serverRemainingTtlMs: entry.serverRemainingTtlMs ?? entry.serverStaleTime,
                staleTime: entry.staleTime,
              });
            } else {
              cache.setEntryData(key, value);
            }
          }
        }
      } catch {}
    }
  }

  if (currentWin) {
    const queue = currentWin.__REKNEW_Q__;
    if (Array.isArray(queue)) {
      for (const [key, val] of queue) {
        if (val && typeof val === 'object' && 'data' in val) {
          const entry = val as {
            data: unknown;
            etag?: string;
            tags?: string[];
            scope?: 'public' | 'private';
            serverRemainingTtlMs?: number;
          };
          cache.setEntryData(key, entry.data, {
            etag: entry.etag,
            tags: entry.tags,
            scope: entry.scope,
            serverRemainingTtlMs: entry.serverRemainingTtlMs,
          });
        } else {
          cache.setEntryData(key, val);
        }
      }
      queue.length = 0;
    }

    currentWin.__REKNEW_PUSH__ = (key: string, val: unknown) => {
      if (val && typeof val === 'object' && 'data' in val) {
        const entry = val as {
          data: unknown;
          etag?: string;
          tags?: string[];
          scope?: 'public' | 'private';
          serverRemainingTtlMs?: number;
        };
        cache.setEntryData(key, entry.data, {
          etag: entry.etag,
          tags: entry.tags,
          scope: entry.scope,
          serverRemainingTtlMs: entry.serverRemainingTtlMs,
        });
      } else {
        cache.setEntryData(key, val);
      }
    };
  }
}

export interface HydrateClientOptions {
  rootElement?: HTMLElement | null;
  element?: React.ReactNode;
  cache?: DataCache;
}

/**
 * Hydrates the client application with synchronous cache ingestion and streaming queue binding.
 */
export function hydrateClient(options: HydrateClientOptions = {}): {
  cache: DataCache;
  root?: Root;
} {
  const cache = options.cache ?? createDataCache();
  ingestInitialCache(cache);

  const container =
    options.rootElement ??
    (typeof document !== 'undefined' ? document.getElementById('root') : null);

  if (!container || !options.element) {
    return { cache };
  }

  const root = hydrateRoot(
    container,
    <DataCacheProvider cache={cache}>{options.element}</DataCacheProvider>,
  );

  return { cache, root };
}
