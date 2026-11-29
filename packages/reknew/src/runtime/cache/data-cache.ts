import type {
  BatchResponsePayload,
  CacheClient,
  CacheEntry,
  CacheKey,
  CacheSnapshot,
  CacheTag,
  ControlEnvelope,
  DataCache,
  DataCacheOptions,
  Loader,
  LoaderClientProxy,
  OptimisticOverlay,
} from '../../types';

export type { DataCache } from '../../types';

import { checkReloadRequiredHeader, getClientBuildId } from '../version-skew';
import { createBatchScheduler } from './batch-scheduler';
import { canonicalJson, isFullCacheKey, parseCacheKey } from './canonical-json';

function createFulfilledThenable<T>(value: T): Promise<T> {
  const promise = Promise.resolve(value) as Promise<T> & {
    status: 'fulfilled';
    value: T;
  };
  promise.status = 'fulfilled';
  promise.value = value;
  return promise;
}

const PENDING_SNAPSHOT: CacheSnapshot<undefined> = Object.freeze({
  status: 'pending',
  data: undefined,
  error: undefined,
  revision: 0,
});

function computeRemainingTtlFromHeaders(headers: Headers, fallbackMs?: number): number | undefined {
  const ageHeader = headers.get('age');
  const cacheControl = headers.get('cache-control');
  if (ageHeader !== null && cacheControl !== null) {
    const sMaxAgeMatch = cacheControl.match(/s-maxage=(\d+)/i);
    if (sMaxAgeMatch?.[1]) {
      const sMaxAge = Number(sMaxAgeMatch[1]);
      const age = Number(ageHeader);
      if (Number.isFinite(sMaxAge) && Number.isFinite(age)) {
        return Math.max(0, (sMaxAge - age) * 1000);
      }
    }
  }
  return fallbackMs;
}

async function defaultPublicFetcher(
  loaderId: string,
  args: unknown,
  opts: { etag?: string; rev?: string },
): Promise<{
  data?: unknown;
  etag?: string;
  tags?: string[];
  serverRemainingTtlMs?: number;
  status: number;
}> {
  let url = `/_reknew/loader/${encodeURIComponent(loaderId)}?args=${encodeURIComponent(canonicalJson(args))}`;
  const buildId = getClientBuildId();
  if (buildId) {
    url += `&v=${encodeURIComponent(buildId)}`;
  }
  if (opts.rev) {
    url += `&rev=${encodeURIComponent(opts.rev)}`;
  }
  const headers = new Headers();
  headers.set('X-Reknew-Request', '1');
  if (opts.etag) {
    headers.set('If-None-Match', opts.etag);
  }
  const response = await globalThis.fetch(url, { headers });
  checkReloadRequiredHeader(response.headers);
  if (response.status === 304) {
    return {
      status: 304,
      serverRemainingTtlMs: computeRemainingTtlFromHeaders(response.headers),
    };
  }
  if (!response.ok) {
    throw new Error(`Loader fetch failed: ${response.status}`);
  }
  const payload = (await response.json()) as {
    data: unknown;
    etag?: string;
    tags?: string[];
    serverStaleTime?: number;
  };
  return {
    data: payload.data,
    etag: payload.etag,
    tags: payload.tags,
    serverRemainingTtlMs: computeRemainingTtlFromHeaders(response.headers, payload.serverStaleTime),
    status: 200,
  };
}

function isControlEnvelope(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const envelopeType = (value as Record<string, unknown>).$type;
  return envelopeType === 'redirect' || envelopeType === 'notFound' || envelopeType === 'error';
}

export function createDataCache(options: DataCacheOptions = {}): DataCache {
  const maxInactiveEntries = options.maxInactiveEntries ?? 50;
  const defaultGcTimeMs = options.defaultGcTimeMs ?? 300_000;
  const disableGc = options.disableGc ?? false;
  let currentUserScope = options.userScope;
  let externalScopeEpoch = 0;
  let currentSuspendOnMissing = options.suspendOnMissing ?? false;
  type TrackedThenable = Promise<unknown> & {
    status?: 'pending' | 'fulfilled' | 'rejected';
    value?: unknown;
    reason?: unknown;
  };
  const pendingSuspendedEntries = new Map<
    CacheKey,
    {
      loader: Loader<unknown, unknown>;
      args: unknown;
      promise: TrackedThenable;
      resolve: (val: unknown) => void;
      reject: (err: unknown) => void;
    }
  >();

  const entries = new Map<CacheKey, CacheEntry<unknown>>();
  const subscribersByKey = new Map<CacheKey, Set<() => void>>();
  const overlaysByKey = new Map<CacheKey, OptimisticOverlay<unknown>[]>();
  const pendingOverlaySnapshots = new Map<CacheKey, CacheSnapshot<unknown>>();
  const inFlightPromises = new Map<CacheKey, Promise<unknown>>();
  const inFlightScopes = new Map<CacheKey, 'public' | 'private'>();
  const ephemeralControlEnvelopes = new Map<
    CacheKey,
    { envelope: unknown; promise: Promise<unknown> }
  >();
  const baseWriteGen = new Map<CacheKey, number>();
  const memoizedObjectKeys = new WeakMap<object, Map<string, CacheKey>>();
  const gcTimers = new Map<CacheKey, ReturnType<typeof setTimeout>>();
  const inactiveKeys: CacheKey[] = [];
  const activeRevTokens: Array<{ token: string; expireAt: number; tags: string[] }> = [];
  const trackedHoistedKeys = new Set<CacheKey>();
  const unhoistedKeys = new Set<CacheKey>();
  const skipInitialRevalidateKeys = new Set<CacheKey>();
  const userScopeListeners = new Set<(newScope: string, prevScope?: string) => void>();
  let overlayIdCounter = 0;
  let batchCounter = 0;
  let lastScopeChangeBatchSeq = 0;

  const bumpWriteGen = (key: CacheKey): number => {
    const next = (baseWriteGen.get(key) ?? 0) + 1;
    baseWriteGen.set(key, next);
    return next;
  };

  const defaultBatchScheduler = createBatchScheduler(async (items) => {
    const buildId = getClientBuildId();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Reknew-Request': '1',
    };
    if (buildId) {
      headers['X-Build-Id'] = buildId;
    }
    const batchSeq = ++batchCounter;
    const requestEpoch = externalScopeEpoch;
    const response = await globalThis.fetch('/_reknew/private-batch', {
      method: 'POST',
      headers,
      body: JSON.stringify({ loaders: items }),
    });
    checkReloadRequiredHeader(response.headers);
    if (!response.ok) {
      throw new Error(`Private batch request failed: ${response.status}`);
    }
    const payload = (await response.json()) as BatchResponsePayload;
    if (requestEpoch !== externalScopeEpoch || batchSeq < lastScopeChangeBatchSeq) {
      throw new Error('Stale userScope batch discarded');
    }
    if (typeof payload.userScope === 'string') {
      if (currentUserScope === undefined) {
        hydrateUserScope(payload.userScope);
      } else if (payload.userScope !== currentUserScope) {
        lastScopeChangeBatchSeq = batchSeq;
        clearPrivateCacheInternal(
          payload.userScope,
          false,
          new Set([...Object.keys(payload.updated ?? {}), ...(payload.notModified ?? [])]),
        );
      }
    }
    return payload;
  }, options.batchSchedulerOptions ?? { delayMs: 4 });

  const effectiveFetcher =
    options.fetcher ??
    (typeof globalThis.fetch === 'function'
      ? async (loaderId, args, opts) => {
          if (opts.scope === 'public') {
            return await defaultPublicFetcher(loaderId, args, opts);
          }
          const item = {
            loaderId,
            args,
            etag: opts.etag,
          };
          const res = await defaultBatchScheduler.scheduleDetailed(item);
          return {
            data: res.data,
            etag: res.etag,
            tags: res.tags,
            status: res.status,
          };
        }
      : undefined);

  function getMemoizedKey(loaderId: string, args: unknown): CacheKey {
    if (args !== null && typeof args === 'object') {
      let byLoader = memoizedObjectKeys.get(args);
      if (!byLoader) {
        byLoader = new Map<string, CacheKey>();
        memoizedObjectKeys.set(args, byLoader);
      }
      const cached = byLoader.get(loaderId);
      if (cached !== undefined) {
        return cached;
      }
      const key = `${loaderId}:${canonicalJson(args)}`;
      byLoader.set(loaderId, key);
      return key;
    }
    return `${loaderId}:${canonicalJson(args)}`;
  }

  function computeSnapshot<TData>(
    key: CacheKey,
    entry?: CacheEntry<unknown>,
    prevRevision = 0,
  ): CacheSnapshot<TData> {
    const nextRev = prevRevision + 1;

    if (!entry || entry.status === 'pending') {
      const overlays = overlaysByKey.get(key);
      if (overlays && overlays.length > 0) {
        let optimisticData: unknown;
        for (const overlay of overlays) {
          optimisticData = overlay.updater(optimisticData);
        }
        if (optimisticData === undefined) {
          return entry
            ? {
                status: 'pending',
                data: undefined,
                error: undefined,
                revision: nextRev,
              }
            : (PENDING_SNAPSHOT as CacheSnapshot<TData>);
        }
        return {
          status: 'resolved',
          data: optimisticData as TData,
          error: undefined,
          revision: nextRev,
          resolvedThenable: createFulfilledThenable(optimisticData as TData),
        };
      }
      return {
        status: 'pending',
        data: undefined,
        error: undefined,
        revision: entry ? nextRev : 0,
      };
    }

    if (entry.status === 'error') {
      return {
        status: 'error',
        data: undefined,
        error: entry.error,
        revision: nextRev,
      };
    }

    let resolvedData = entry.baseData;
    const overlays = overlaysByKey.get(key);
    if (overlays && overlays.length > 0) {
      for (const overlay of overlays) {
        const nextVal = overlay.updater(resolvedData);
        if (nextVal !== undefined) {
          resolvedData = nextVal;
        }
      }
    }

    return {
      status: 'resolved',
      data: resolvedData as TData,
      error: undefined,
      revision: nextRev,
      resolvedThenable: createFulfilledThenable(resolvedData as TData),
    };
  }

  function notifySubscribers(key: CacheKey): void {
    const listeners = subscribersByKey.get(key);
    if (listeners) {
      for (const listener of listeners) {
        listener();
      }
    }
  }

  function getSnapshot<TData = unknown>(key: CacheKey): CacheSnapshot<TData> {
    const entry = entries.get(key);
    if (!entry) {
      const pendingOverlay = pendingOverlaySnapshots.get(key);
      if (pendingOverlay) {
        return pendingOverlay as CacheSnapshot<TData>;
      }
      return PENDING_SNAPSHOT as CacheSnapshot<TData>;
    }
    return entry.snapshot as CacheSnapshot<TData>;
  }

  function touchEntry(key: CacheKey, serverRemainingTtlMs?: number): void {
    const entry = entries.get(key);
    if (!entry) {
      return;
    }
    const effectiveTtl =
      entry.scope === 'public'
        ? serverRemainingTtlMs !== undefined
          ? Math.min(entry.staleTimeMs, serverRemainingTtlMs)
          : entry.staleTimeMs
        : entry.staleTimeMs;
    entry.staleAt = performance.now() + effectiveTtl;
    entry.isRevalidating = false;
  }

  function scheduleGc(key: CacheKey, gcTimeMs: number): void {
    if (disableGc) {
      return;
    }
    const existing = gcTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      gcTimers.delete(key);
      const subs = subscribersByKey.get(key);
      if (!subs || subs.size === 0) {
        entries.delete(key);
        overlaysByKey.delete(key);
        pendingOverlaySnapshots.delete(key);
        pendingSuspendedEntries.delete(key);
        const idx = inactiveKeys.indexOf(key);
        if (idx !== -1) {
          inactiveKeys.splice(idx, 1);
        }
        notifySubscribers(key);
      }
    }, gcTimeMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    gcTimers.set(key, timer);
  }

  function markInactive(key: CacheKey, gcTimeMs: number): void {
    if (disableGc) {
      return;
    }
    const existingTimer = gcTimers.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      gcTimers.delete(key);
    }

    const idx = inactiveKeys.indexOf(key);
    if (idx !== -1) {
      inactiveKeys.splice(idx, 1);
    }
    inactiveKeys.push(key);

    while (inactiveKeys.length > maxInactiveEntries) {
      const oldestKey = inactiveKeys.shift();
      if (oldestKey) {
        const subs = subscribersByKey.get(oldestKey);
        if (!subs || subs.size === 0) {
          entries.delete(oldestKey);
          overlaysByKey.delete(oldestKey);
          pendingOverlaySnapshots.delete(oldestKey);
          const t = gcTimers.get(oldestKey);
          if (t) {
            clearTimeout(t);
            gcTimers.delete(oldestKey);
          }
          notifySubscribers(oldestKey);
        }
      }
    }

    scheduleGc(key, gcTimeMs);
  }

  function subscribeKey(key: CacheKey, listener: () => void): () => void {
    let listeners = subscribersByKey.get(key);
    if (!listeners) {
      listeners = new Set();
      subscribersByKey.set(key, listeners);
    }
    listeners.add(listener);

    const timer = gcTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      gcTimers.delete(key);
    }

    const inactiveIdx = inactiveKeys.indexOf(key);
    if (inactiveIdx !== -1) {
      inactiveKeys.splice(inactiveIdx, 1);
    }

    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) {
        subscribersByKey.delete(key);
        if (entries.has(key) || overlaysByKey.has(key)) {
          const entry = entries.get(key);
          if (entry?.status === 'error') {
            entries.delete(key);
          } else {
            const gcMs = entry?.gcTimeMs ?? defaultGcTimeMs;
            markInactive(key, gcMs);
          }
        }
      }
    };
  }

  function setEntryData<TData = unknown>(
    key: CacheKey,
    data: TData,
    meta?: {
      etag?: string;
      tags?: string[];
      serverRemainingTtlMs?: number;
      scope?: 'public' | 'private';
      staleTime?: number;
      gcTime?: number;
      hydrated?: boolean;
    },
  ): void {
    pendingOverlaySnapshots.delete(key);
    pendingSuspendedEntries.delete(key);
    ephemeralControlEnvelopes.delete(key);
    bumpWriteGen(key);
    const inFlight = inFlightPromises.get(key) as
      | (Promise<unknown> & {
          status?: 'pending' | 'fulfilled' | 'rejected';
          value?: unknown;
          __resolve?: (val: unknown) => void;
        })
      | undefined;
    if (inFlight) {
      inFlightPromises.delete(key);
      inFlightScopes.delete(key);
      if (inFlight.__resolve) {
        inFlight.status = 'fulfilled';
        inFlight.value = data;
        inFlight.__resolve(data);
      }
    }

    const existing = entries.get(key);
    const scope = meta?.scope ?? existing?.scope ?? 'private';
    const staleTimeMs = meta?.staleTime ?? existing?.staleTimeMs ?? meta?.serverRemainingTtlMs ?? 0;
    const gcTimeMs = meta?.gcTime ?? existing?.gcTimeMs ?? defaultGcTimeMs;
    const effectiveTtl =
      scope === 'public'
        ? meta?.serverRemainingTtlMs !== undefined
          ? Math.min(staleTimeMs, meta.serverRemainingTtlMs)
          : staleTimeMs
        : staleTimeMs;

    if (meta?.hydrated) {
      skipInitialRevalidateKeys.add(key);
    } else {
      skipInitialRevalidateKeys.delete(key);
    }

    const prevRev = existing?.snapshot?.revision ?? 0;

    const entry: CacheEntry<unknown> = {
      key,
      status: 'resolved',
      baseData: data,
      error: undefined,
      etag: meta?.etag ?? existing?.etag,
      tags: meta?.tags ?? existing?.tags ?? [],
      scope,
      staleAt: performance.now() + effectiveTtl,
      staleTimeMs,
      gcTimeMs,
      isRevalidating: false,
      lastRevalidateErrorAt: 0,
      inFlightPromise: undefined,
      snapshot: {
        status: 'pending',
        data: undefined,
        error: undefined,
        revision: prevRev,
      },
    };

    entry.snapshot = computeSnapshot(key, entry, prevRev);
    entries.set(key, entry);

    const subs = subscribersByKey.get(key);
    if (!subs || subs.size === 0) {
      markInactive(key, gcTimeMs);
    }

    notifySubscribers(key);
  }

  function setEntryError(key: CacheKey, error: Error): void {
    pendingOverlaySnapshots.delete(key);
    pendingSuspendedEntries.delete(key);
    const inFlight = inFlightPromises.get(key) as
      | (Promise<unknown> & {
          status?: 'pending' | 'fulfilled' | 'rejected';
          reason?: unknown;
          __reject?: (err: unknown) => void;
        })
      | undefined;
    if (inFlight) {
      inFlightPromises.delete(key);
      inFlightScopes.delete(key);
      if (inFlight.__reject) {
        inFlight.status = 'rejected';
        inFlight.reason = error;
        inFlight.__reject(error);
      }
    }

    const existing = entries.get(key);
    const prevRev = existing?.snapshot?.revision ?? 0;

    const entry: CacheEntry<unknown> = {
      key,
      status: 'error',
      baseData: existing?.baseData,
      error,
      etag: existing?.etag,
      tags: existing?.tags ?? [],
      scope: existing?.scope ?? 'private',
      staleAt: 0,
      staleTimeMs: existing?.staleTimeMs ?? 0,
      gcTimeMs: existing?.gcTimeMs ?? defaultGcTimeMs,
      isRevalidating: false,
      lastRevalidateErrorAt: performance.now(),
      inFlightPromise: undefined,
      snapshot: {
        status: 'pending',
        data: undefined,
        error: undefined,
        revision: prevRev,
      },
    };

    entry.snapshot = computeSnapshot(key, entry, prevRev);
    entries.set(key, entry);

    const subs = subscribersByKey.get(key);
    if (!subs || subs.size === 0) {
      markInactive(key, entry.gcTimeMs);
    }

    notifySubscribers(key);
  }

  function applyOptimistic<TData = unknown>(
    key: CacheKey,
    updater: (prev: TData | undefined) => TData,
  ): () => void {
    const overlayId = `ov_${++overlayIdCounter}`;
    let overlays = overlaysByKey.get(key);
    if (!overlays) {
      overlays = [];
      overlaysByKey.set(key, overlays);
    }
    overlays.push({ id: overlayId, updater: updater as (prev: unknown) => unknown });

    const entry = entries.get(key);
    if (entry) {
      const prevRev = entry.snapshot.revision;
      entry.snapshot = computeSnapshot(key, entry, prevRev);
      pendingOverlaySnapshots.delete(key);
      pendingSuspendedEntries.delete(key);
    } else {
      const prevRev = pendingOverlaySnapshots.get(key)?.revision ?? 0;
      pendingOverlaySnapshots.set(key, computeSnapshot(key, undefined, prevRev));
    }
    notifySubscribers(key);

    const rollback = (() => {
      const current = overlaysByKey.get(key);
      if (current) {
        const filtered = current.filter((o) => o.id !== overlayId);
        if (filtered.length === 0) {
          overlaysByKey.delete(key);
        } else {
          overlaysByKey.set(key, filtered);
        }
      }
      const existingEntry = entries.get(key);
      if (existingEntry) {
        const rev = existingEntry.snapshot.revision;
        existingEntry.snapshot = computeSnapshot(key, existingEntry, rev);
        pendingOverlaySnapshots.delete(key);
        pendingSuspendedEntries.delete(key);
      } else if (overlaysByKey.has(key)) {
        const prevRev = pendingOverlaySnapshots.get(key)?.revision ?? 0;
        pendingOverlaySnapshots.set(key, computeSnapshot(key, undefined, prevRev));
      } else {
        pendingOverlaySnapshots.delete(key);
        pendingSuspendedEntries.delete(key);
      }
      notifySubscribers(key);
    }) as (() => void) & { overlayId?: string };
    rollback.overlayId = overlayId;
    return rollback;
  }

  function addRevisionToken(token: string, tags: string[], expireAt?: number): void {
    const parts = token.split('.');
    const parsedExp = Number(parts[0]);
    const finalExpireAt =
      expireAt !== undefined
        ? expireAt
        : Number.isFinite(parsedExp) && parsedExp > 0
          ? parsedExp
          : Date.now() + 15_000;
    activeRevTokens.push({ token, expireAt: finalExpireAt, tags });
  }

  function getRevisionTokenForTags(tags: string[]): string | undefined {
    if (!tags || tags.length === 0 || activeRevTokens.length === 0) {
      return undefined;
    }
    const now = Date.now();
    for (let i = activeRevTokens.length - 1; i >= 0; i--) {
      const item = activeRevTokens[i];
      if (item && item.expireAt <= now) {
        activeRevTokens.splice(i, 1);
      }
    }
    for (let i = activeRevTokens.length - 1; i >= 0; i--) {
      const item = activeRevTokens[i];
      if (item?.tags.some((t) => tags.includes(t))) {
        return item.token;
      }
    }
    return undefined;
  }

  function refetchEntryWithGuards(
    key: CacheKey,
    loaderId: string,
    args: unknown,
    entry: CacheEntry<unknown>,
  ): Promise<void> {
    if (!effectiveFetcher) {
      return Promise.resolve();
    }
    const existingInFlight = inFlightPromises.get(key);
    if (existingInFlight) {
      return existingInFlight.then(
        () => undefined,
        () => undefined,
      );
    }
    const reqGen = baseWriteGen.get(key) ?? 0;
    const reqEpoch = externalScopeEpoch;
    const revToken = entry.scope === 'public' ? getRevisionTokenForTags(entry.tags) : undefined;

    let refetchPromise!: TrackedThenable;
    refetchPromise = effectiveFetcher(loaderId, args, {
      etag: entry.etag,
      scope: entry.scope,
      rev: revToken,
    })
      .then((res) => {
        if (entry.scope === 'private' && reqEpoch !== externalScopeEpoch) {
          const staleErr = new Error('Stale userScope response discarded');
          refetchPromise.status = 'rejected';
          refetchPromise.reason = staleErr;
          throw staleErr;
        }
        if ((baseWriteGen.get(key) ?? 0) !== reqGen) {
          const currentVal = entries.get(key)?.baseData;
          refetchPromise.status = 'fulfilled';
          refetchPromise.value = currentVal;
          return currentVal;
        }
        if (res.status === 200) {
          if (isControlEnvelope(res.data)) {
            entries.delete(key);
            notifySubscribers(key);
            refetchPromise.status = 'fulfilled';
            refetchPromise.value = res.data;
            return res.data;
          }
          setEntryData(key, res.data, {
            etag: res.etag,
            tags: res.tags ?? entry.tags,
            serverRemainingTtlMs: res.serverRemainingTtlMs,
            scope: entry.scope,
            staleTime: entry.staleTimeMs,
            gcTime: entry.gcTimeMs,
          });
          refetchPromise.status = 'fulfilled';
          refetchPromise.value = res.data;
          return res.data;
        }
        if (res.status === 304) {
          touchEntry(key, res.serverRemainingTtlMs);
          const currentVal = entries.get(key)?.baseData;
          refetchPromise.status = 'fulfilled';
          refetchPromise.value = currentVal;
          return currentVal;
        }
        const latestEntry = entries.get(key);
        if (latestEntry?.status === 'resolved') {
          latestEntry.isRevalidating = false;
          latestEntry.lastRevalidateErrorAt = performance.now();
          refetchPromise.status = 'fulfilled';
          refetchPromise.value = latestEntry.baseData;
          return latestEntry.baseData;
        }
        const statusErr = new Error(`Fetcher returned status ${res.status}`);
        setEntryError(key, statusErr);
        refetchPromise.status = 'rejected';
        refetchPromise.reason = statusErr;
        throw statusErr;
      })
      .catch((err: unknown) => {
        if (entry.scope === 'private' && reqEpoch !== externalScopeEpoch) {
          refetchPromise.status = 'rejected';
          refetchPromise.reason = err;
          throw err;
        }
        if ((baseWriteGen.get(key) ?? 0) !== reqGen) {
          const currentVal = entries.get(key)?.baseData;
          refetchPromise.status = 'fulfilled';
          refetchPromise.value = currentVal;
          return currentVal;
        }
        const latestEntry = entries.get(key);
        if (latestEntry?.status === 'resolved') {
          latestEntry.isRevalidating = false;
          latestEntry.lastRevalidateErrorAt = performance.now();
          refetchPromise.status = 'fulfilled';
          refetchPromise.value = latestEntry.baseData;
          return latestEntry.baseData;
        }
        const errorObj = err instanceof Error ? err : new Error(String(err));
        setEntryError(key, errorObj);
        refetchPromise.status = 'rejected';
        refetchPromise.reason = errorObj;
        throw errorObj;
      })
      .finally(() => {
        if (inFlightPromises.get(key) === refetchPromise) {
          inFlightPromises.delete(key);
          inFlightScopes.delete(key);
        }
      });

    refetchPromise.status = 'pending';
    inFlightPromises.set(key, refetchPromise);
    inFlightScopes.set(key, entry.scope);
    return refetchPromise.then(
      () => undefined,
      () => undefined,
    );
  }

  function applyActionSuccess(
    updatedLoaders: Record<
      CacheKey,
      {
        data: unknown;
        etag?: string;
        tags?: string[];
        scope?: 'public' | 'private';
        staleTime?: number;
        serverStaleTime?: number;
      }
    >,
    invalidatedTags: string[],
    rev?: string,
    clearAllOverlays = true,
    removeOverlayIds?: ReadonlySet<string>,
    invalidatedKeys?: string[],
  ): void {
    if (rev && invalidatedTags.length > 0) {
      addRevisionToken(rev, invalidatedTags);
    }
    for (const [key, update] of Object.entries(updatedLoaders)) {
      skipInitialRevalidateKeys.delete(key);
      bumpWriteGen(key);
      if (clearAllOverlays) {
        overlaysByKey.delete(key);
      } else if (removeOverlayIds && removeOverlayIds.size > 0) {
        const current = overlaysByKey.get(key);
        if (current) {
          const filtered = current.filter((o) => !removeOverlayIds.has(o.id));
          if (filtered.length === 0) {
            overlaysByKey.delete(key);
          } else {
            overlaysByKey.set(key, filtered);
          }
        }
      }
      pendingOverlaySnapshots.delete(key);
      pendingSuspendedEntries.delete(key);
      const inFlight = inFlightPromises.get(key) as
        | (Promise<unknown> & {
            status?: 'pending' | 'fulfilled' | 'rejected';
            value?: unknown;
            __resolve?: (val: unknown) => void;
          })
        | undefined;
      if (inFlight) {
        inFlightPromises.delete(key);
        inFlightScopes.delete(key);
        if (inFlight.__resolve) {
          inFlight.status = 'fulfilled';
          inFlight.value = update.data;
          inFlight.__resolve(update.data);
        }
      }
      const existing = entries.get(key);
      const prevRev = existing?.snapshot?.revision ?? 0;
      const gcTimeMs = existing?.gcTimeMs ?? defaultGcTimeMs;
      const scope = update.scope ?? existing?.scope ?? 'private';
      const staleTimeMs = update.staleTime ?? existing?.staleTimeMs ?? 0;
      const effectiveTtl =
        scope === 'public' && update.serverStaleTime !== undefined
          ? Math.min(staleTimeMs, update.serverStaleTime)
          : staleTimeMs;

      const entry: CacheEntry<unknown> = {
        key,
        status: 'resolved',
        baseData: update.data,
        error: undefined,
        etag: update.etag ?? existing?.etag,
        tags: update.tags ?? existing?.tags ?? [],
        scope,
        staleAt: performance.now() + effectiveTtl,
        staleTimeMs,
        gcTimeMs,
        isRevalidating: false,
        lastRevalidateErrorAt: 0,
        inFlightPromise: undefined,
        snapshot: {
          status: 'pending',
          data: undefined,
          error: undefined,
          revision: prevRev,
        },
      };
      entry.snapshot = computeSnapshot(key, entry, prevRev);
      entries.set(key, entry);

      const subs = subscribersByKey.get(key);
      if (!subs || subs.size === 0) {
        markInactive(key, gcTimeMs);
      }

      notifySubscribers(key);
    }

    if (invalidatedTags.length > 0) {
      ephemeralControlEnvelopes.clear();
    } else if (invalidatedKeys && invalidatedKeys.length > 0) {
      for (const k of ephemeralControlEnvelopes.keys()) {
        if (
          invalidatedKeys.some(
            (invKey) => invKey === k || (!isFullCacheKey(invKey) && k.startsWith(`${invKey}:`)),
          )
        ) {
          ephemeralControlEnvelopes.delete(k);
        }
      }
    }

    const matchedEntryKeys = new Set<CacheKey>();
    if (invalidatedTags.length > 0) {
      const tagSet = new Set(invalidatedTags);
      for (const [key, entry] of entries.entries()) {
        if (!updatedLoaders[key] && entry.tags.some((tag) => tagSet.has(tag))) {
          matchedEntryKeys.add(key);
        }
      }
    }
    if (invalidatedKeys && invalidatedKeys.length > 0) {
      for (const key of entries.keys()) {
        if (
          !updatedLoaders[key] &&
          invalidatedKeys.some(
            (invKey) => invKey === key || (!isFullCacheKey(invKey) && key.startsWith(`${invKey}:`)),
          )
        ) {
          matchedEntryKeys.add(key);
        }
      }
    }

    for (const key of matchedEntryKeys) {
      const entry = entries.get(key);
      if (!entry) {
        continue;
      }
      skipInitialRevalidateKeys.delete(key);
      entry.staleAt = 0;
      if (clearAllOverlays) {
        overlaysByKey.delete(key);
      }
      pendingOverlaySnapshots.delete(key);
      pendingSuspendedEntries.delete(key);
      entry.snapshot = computeSnapshot(key, entry, entry.snapshot.revision);
      notifySubscribers(key);

      const subs = subscribersByKey.get(key);
      if (subs && subs.size > 0 && effectiveFetcher && !inFlightPromises.has(key)) {
        const { loaderId, args: parsedArgs } = parseCacheKey(key);
        void refetchEntryWithGuards(key, loaderId, parsedArgs, entry);
      }
    }
  }

  async function invalidate(
    target: CacheTag | Loader<unknown, unknown>,
    args?: unknown,
  ): Promise<void> {
    const promises: Promise<unknown>[] = [];

    if (typeof target === 'string') {
      const tag = target;
      ephemeralControlEnvelopes.clear();
      for (const [key, entry] of entries.entries()) {
        if (entry.tags.includes(tag)) {
          skipInitialRevalidateKeys.delete(key);
          entry.staleAt = 0;
          entry.snapshot = computeSnapshot(key, entry, entry.snapshot.revision);
          const subs = subscribersByKey.get(key);
          if (subs && subs.size > 0 && effectiveFetcher) {
            const { loaderId, args: parsedArgs } = parseCacheKey(key);
            promises.push(refetchEntryWithGuards(key, loaderId, parsedArgs, entry));
          }
        }
      }
    } else {
      const loader = target;
      const key = getMemoizedKey(loader.id, args);
      if (args !== undefined) {
        ephemeralControlEnvelopes.delete(key);
      } else {
        for (const k of ephemeralControlEnvelopes.keys()) {
          if (k.startsWith(`${loader.id}:`)) {
            ephemeralControlEnvelopes.delete(k);
          }
        }
      }
      const entry = entries.get(key);
      if (entry) {
        skipInitialRevalidateKeys.delete(key);
        entry.staleAt = 0;
        entry.snapshot = computeSnapshot(key, entry, entry.snapshot.revision);
        const subs = subscribersByKey.get(key);
        if (subs && subs.size > 0 && effectiveFetcher) {
          promises.push(refetchEntryWithGuards(key, loader.id, args, entry));
        }
      }
    }

    await Promise.all(promises);
  }

  function notifyUserScopeChange(newScope: string, prevScope?: string): void {
    options.onUserScopeChange?.(newScope, prevScope);
    for (const listener of userScopeListeners) {
      listener(newScope, prevScope);
    }
  }

  function subscribeUserScope(
    listener: (newScope: string, prevScope?: string) => void,
  ): () => void {
    userScopeListeners.add(listener);
    return () => {
      userScopeListeners.delete(listener);
    };
  }

  function clearPrivateCacheInternal(
    newUserScope?: string,
    bumpExternal = true,
    preserveWriteGenKeys?: Set<CacheKey>,
  ): void {
    const prevScope = currentUserScope;
    currentUserScope = newUserScope;
    if (bumpExternal) {
      externalScopeEpoch += 1;
    }

    activeRevTokens.length = 0;
    ephemeralControlEnvelopes.clear();

    for (const [key, entry] of entries.entries()) {
      if (entry.scope === 'private') {
        if (!preserveWriteGenKeys?.has(key)) {
          bumpWriteGen(key);
        }
        entries.delete(key);
        overlaysByKey.delete(key);
        pendingOverlaySnapshots.delete(key);
        pendingSuspendedEntries.delete(key);
        skipInitialRevalidateKeys.delete(key);
        const inactiveIdx = inactiveKeys.indexOf(key);
        if (inactiveIdx !== -1) {
          inactiveKeys.splice(inactiveIdx, 1);
        }
        const timer = gcTimers.get(key);
        if (timer) {
          clearTimeout(timer);
          gcTimers.delete(key);
        }
        if (!preserveWriteGenKeys?.has(key)) {
          notifySubscribers(key);
        }
      }
    }

    for (const key of pendingOverlaySnapshots.keys()) {
      if (entries.get(key)?.scope !== 'public') {
        pendingOverlaySnapshots.delete(key);
        pendingSuspendedEntries.delete(key);
        overlaysByKey.delete(key);
        notifySubscribers(key);
      }
    }

    if (bumpExternal) {
      const staleScopeErr = new Error('Private cache cleared due to userScope change');
      for (const [key, scope] of inFlightScopes.entries()) {
        if (scope === 'private') {
          const inFlight = inFlightPromises.get(key) as
            | (Promise<unknown> & {
                status?: 'pending' | 'fulfilled' | 'rejected';
                reason?: unknown;
                __reject?: (err: unknown) => void;
              })
            | undefined;
          inFlightPromises.delete(key);
          inFlightScopes.delete(key);
          if (inFlight?.__reject) {
            inFlight.status = 'rejected';
            inFlight.reason = staleScopeErr;
            inFlight.__reject(staleScopeErr);
          }
          notifySubscribers(key);
        }
      }
    }

    if (newUserScope !== undefined && newUserScope !== prevScope) {
      notifyUserScopeChange(newUserScope, prevScope);
    }
  }

  function clearErrorEntries(keyPrefix?: string): void {
    for (const [key, entry] of entries.entries()) {
      if (entry.status === 'error' && (!keyPrefix || key.startsWith(keyPrefix))) {
        bumpWriteGen(key);
        entries.delete(key);
        notifySubscribers(key);
      }
    }
    for (const key of ephemeralControlEnvelopes.keys()) {
      if (!keyPrefix || key.startsWith(keyPrefix)) {
        ephemeralControlEnvelopes.delete(key);
        notifySubscribers(key);
      }
    }
  }

  function clearPrivateCache(newUserScope?: string): void {
    clearPrivateCacheInternal(newUserScope, true);
  }

  function getUserScope(): string | undefined {
    return currentUserScope;
  }

  function setUserScope(scope: string): void {
    const prev = currentUserScope;
    if (prev !== undefined && scope !== prev) {
      clearPrivateCacheInternal(scope, true);
      return;
    }
    currentUserScope = scope;
    if (scope !== prev) {
      externalScopeEpoch += 1;
      notifyUserScopeChange(scope, prev);
    }
  }

  function hydrateUserScope(scope: string): void {
    if (currentUserScope === undefined) {
      currentUserScope = scope;
    }
  }

  function setSuspendOnMissing(enabled: boolean, opts?: { flushPending?: boolean }): void {
    currentSuspendOnMissing = enabled;
    if (!enabled && opts?.flushPending === true && pendingSuspendedEntries.size > 0) {
      const pendingItems = Array.from(pendingSuspendedEntries.entries());
      pendingSuspendedEntries.clear();
      for (const [key, item] of pendingItems) {
        inFlightPromises.delete(key);
        inFlightScopes.delete(key);
        getOrCreatePromise(item.loader, item.args, key).then(
          (val) => {
            item.promise.status = 'fulfilled';
            item.promise.value = val;
            item.resolve(val);
          },
          (err) => {
            item.promise.status = 'rejected';
            item.promise.reason = err;
            item.reject(err);
          },
        );
      }
    }
  }

  function dumpInitialData(
    initialEntries: Array<{
      key: CacheKey;
      data: unknown;
      etag?: string;
      tags?: string[];
      staleAt?: number;
      scope?: 'public' | 'private';
    }>,
  ): void {
    for (const item of initialEntries) {
      setEntryData(item.key, item.data, {
        etag: item.etag,
        tags: item.tags,
        scope: item.scope,
      });
      if (item.staleAt !== undefined) {
        const entry = entries.get(item.key);
        if (entry) {
          entry.staleAt = item.staleAt;
        }
      }
    }
  }

  function getEntry<TArgs, TData>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
  ): CacheEntry<TData> | undefined {
    const key = getMemoizedKey(loader.id, args);
    return entries.get(key) as CacheEntry<TData> | undefined;
  }

  function getData<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): TData | undefined {
    const key = getMemoizedKey(loader.id, args);
    return getSnapshot<TData>(key).data;
  }

  function setData<TArgs, TData>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
    updater: NoInfer<TData> | ((prev: NoInfer<TData> | undefined) => NoInfer<TData> | undefined),
  ): void {
    const key = getMemoizedKey(loader.id, args);
    const prevData = getData(loader, args);
    const nextData =
      typeof updater === 'function'
        ? (updater as (prev: TData | undefined) => TData | undefined)(prevData)
        : updater;
    if (nextData === undefined) {
      return;
    }
    setEntryData(key, nextData as TData, {
      scope: loader.options.scope ?? 'private',
      staleTime: loader.options.staleTime,
      gcTime: loader.options.gcTime,
    });
  }

  function trackHoistedKeys(keys: Iterable<CacheKey>): void {
    trackedHoistedKeys.clear();
    unhoistedKeys.clear();
    ephemeralControlEnvelopes.clear();
    for (const k of keys) {
      trackedHoistedKeys.add(k);
    }
  }

  function isHoistedKey(key: CacheKey): boolean {
    return trackedHoistedKeys.has(key);
  }

  function markUnhoistedKey(key: CacheKey): void {
    unhoistedKeys.add(key);
  }

  function getUnhoistedKeys(): Set<CacheKey> {
    return new Set(unhoistedKeys);
  }

  function getActionTargetKeys(): CacheKey[] {
    const result: CacheKey[] = [];
    const seen = new Set<CacheKey>();

    for (const [key, overlays] of overlaysByKey.entries()) {
      if (overlays.length > 0 && !seen.has(key)) {
        seen.add(key);
        result.push(key);
      }
    }

    for (const [key, subs] of subscribersByKey.entries()) {
      if (subs.size > 0 && !seen.has(key)) {
        seen.add(key);
        result.push(key);
      }
    }

    for (const key of entries.keys()) {
      if (!seen.has(key)) {
        seen.add(key);
        result.push(key);
      }
    }

    return result;
  }

  function getOrCreatePromise<TArgs = unknown, TData = unknown>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
    key: CacheKey,
    options?: { isPrefetch?: boolean },
  ): Promise<TData> {
    if (!options?.isPrefetch && trackedHoistedKeys.size > 0 && !trackedHoistedKeys.has(key)) {
      unhoistedKeys.add(key);
    }

    if (!options?.isPrefetch) {
      const ephemeral = ephemeralControlEnvelopes.get(key);
      if (ephemeral) {
        return ephemeral.promise as Promise<TData>;
      }
    }

    const existing = inFlightPromises.get(key);
    if (existing) {
      return existing as Promise<TData>;
    }

    if (currentSuspendOnMissing) {
      let resolveFn: ((val: TData) => void) | undefined;
      let rejectFn: ((reason: unknown) => void) | undefined;
      const pendingPromise = new Promise<TData>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
      }) as Promise<TData> & {
        status?: 'pending' | 'fulfilled' | 'rejected';
        value?: TData;
        reason?: unknown;
        __resolve?: (val: TData) => void;
        __reject?: (reason: unknown) => void;
      };
      pendingPromise.status = 'pending';
      pendingPromise.__resolve = resolveFn;
      pendingPromise.__reject = rejectFn;
      if (resolveFn && rejectFn) {
        pendingSuspendedEntries.set(key, {
          loader: loader as Loader<unknown, unknown>,
          args,
          promise: pendingPromise as TrackedThenable,
          resolve: resolveFn as (val: unknown) => void,
          reject: rejectFn,
        });
      }
      inFlightPromises.set(key, pendingPromise as Promise<unknown>);
      inFlightScopes.set(key, loader.options.scope ?? 'private');
      return pendingPromise;
    }

    if (!effectiveFetcher) {
      const err = new Error(`No fetcher configured for ${key}`);
      const errPromise = Promise.reject(err) as Promise<TData> & {
        status?: 'pending' | 'fulfilled' | 'rejected';
        value?: TData;
        reason?: unknown;
      };
      errPromise.status = 'rejected';
      errPromise.reason = err;
      return errPromise;
    }

    const currentEntry = entries.get(key);
    const loaderScope = loader.options.scope ?? 'private';
    const computedTags: string[] = [];
    const loaderOptionsWithTag = loader.options as { cacheTag?: (args: unknown) => string[] };
    if (typeof loaderOptionsWithTag?.cacheTag === 'function') {
      try {
        const tags = loaderOptionsWithTag.cacheTag(args);
        if (Array.isArray(tags)) {
          computedTags.push(...tags);
        }
      } catch {}
    }
    if (currentEntry?.tags) {
      for (const t of currentEntry.tags) {
        if (!computedTags.includes(t)) {
          computedTags.push(t);
        }
      }
    }
    const rev = loaderScope === 'public' ? getRevisionTokenForTags(computedTags) : undefined;
    let reactPromise: Promise<TData> & {
      status?: 'pending' | 'fulfilled' | 'rejected';
      value?: TData;
      reason?: unknown;
    };

    const requestEpoch = externalScopeEpoch;
    const reqGen = baseWriteGen.get(key) ?? 0;
    let rawFetchPromise: Promise<{
      status: number;
      data?: unknown;
      etag?: string;
      tags?: string[];
      serverRemainingTtlMs?: number;
    }>;
    try {
      const maybePromise = effectiveFetcher(loader.id, args, {
        etag: currentEntry?.etag,
        scope: loaderScope,
        rev,
      });
      rawFetchPromise =
        maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === 'function'
          ? (maybePromise as Promise<{
              status: number;
              data?: unknown;
              etag?: string;
              tags?: string[];
              serverRemainingTtlMs?: number;
            }>)
          : Promise.resolve(maybePromise);
    } catch (syncErr) {
      rawFetchPromise = Promise.reject(syncErr);
    }

    const fetcherPromise = rawFetchPromise.then(
      async (res) => {
        try {
          if (loaderScope === 'private' && requestEpoch !== externalScopeEpoch) {
            const staleScopeErr = new Error('Stale userScope response discarded');
            reactPromise.status = 'rejected';
            reactPromise.reason = staleScopeErr;
            throw staleScopeErr;
          }
          if (res.status === 200) {
            const resolvedValue = res.data as TData;
            reactPromise.status = 'fulfilled';
            reactPromise.value = resolvedValue;
            if (isControlEnvelope(res.data)) {
              if (!options?.isPrefetch) {
                ephemeralControlEnvelopes.set(key, {
                  envelope: res.data,
                  promise: reactPromise,
                });
              }
              if (currentEntry?.isRevalidating) {
                currentEntry.isRevalidating = false;
                entries.delete(key);
                notifySubscribers(key);
              }
            } else if ((baseWriteGen.get(key) ?? 0) === reqGen) {
              setEntryData(key, res.data, {
                etag: res.etag,
                tags: res.tags,
                serverRemainingTtlMs: res.serverRemainingTtlMs,
                scope: loaderScope,
                staleTime: loader.options.staleTime ?? 0,
                gcTime: loader.options.gcTime,
              });
            } else {
              return (entries.get(key)?.baseData ?? resolvedValue) as TData;
            }
            return resolvedValue;
          }
          if (res.status === 304) {
            const latestEntry = entries.get(key);
            if (latestEntry?.status !== 'resolved') {
              let fallbackRes: {
                status: number;
                data?: unknown;
                etag?: string;
                tags?: string[];
                serverRemainingTtlMs?: number;
              };
              try {
                fallbackRes = await effectiveFetcher(loader.id, args, {
                  etag: undefined,
                  scope: loaderScope,
                  rev,
                });
              } catch (fallbackErr: unknown) {
                const err =
                  fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr));
                reactPromise.status = 'rejected';
                reactPromise.reason = err;
                if (
                  !(loaderScope === 'private' && requestEpoch !== externalScopeEpoch) &&
                  (baseWriteGen.get(key) ?? 0) === reqGen
                ) {
                  setEntryError(key, err);
                }
                throw err;
              }
              if (loaderScope === 'private' && requestEpoch !== externalScopeEpoch) {
                const staleScopeErr = new Error('Stale userScope response discarded');
                reactPromise.status = 'rejected';
                reactPromise.reason = staleScopeErr;
                throw staleScopeErr;
              }
              if (fallbackRes.status !== 200) {
                const fallbackErr = new Error(`Fetcher returned status ${fallbackRes.status}`);
                reactPromise.status = 'rejected';
                reactPromise.reason = fallbackErr;
                if ((baseWriteGen.get(key) ?? 0) === reqGen) {
                  setEntryError(key, fallbackErr);
                }
                throw fallbackErr;
              }
              if (isControlEnvelope(fallbackRes.data)) {
                if (!options?.isPrefetch) {
                  ephemeralControlEnvelopes.set(key, {
                    envelope: fallbackRes.data,
                    promise: reactPromise,
                  });
                }
              } else if ((baseWriteGen.get(key) ?? 0) === reqGen) {
                setEntryData(key, fallbackRes.data, {
                  etag: fallbackRes.etag,
                  tags: fallbackRes.tags,
                  serverRemainingTtlMs: fallbackRes.serverRemainingTtlMs,
                  scope: loaderScope,
                  staleTime: loader.options.staleTime ?? 0,
                  gcTime: loader.options.gcTime,
                });
              }
              reactPromise.status = 'fulfilled';
              reactPromise.value = fallbackRes.data as TData;
              return fallbackRes.data as TData;
            }
            const resolvedValue = latestEntry.baseData as TData;
            reactPromise.status = 'fulfilled';
            reactPromise.value = resolvedValue;
            touchEntry(key, res.serverRemainingTtlMs);
            return resolvedValue;
          }
          const statusErr = new Error(`Fetcher returned status ${res.status}`);
          reactPromise.status = 'rejected';
          reactPromise.reason = statusErr;
          if ((baseWriteGen.get(key) ?? 0) === reqGen) {
            const latestEntry = entries.get(key);
            if (latestEntry?.status === 'resolved') {
              latestEntry.isRevalidating = false;
              latestEntry.lastRevalidateErrorAt = performance.now();
            } else {
              setEntryError(key, statusErr);
            }
          }
          throw statusErr;
        } finally {
          if (inFlightPromises.get(key) === reactPromise) {
            inFlightPromises.delete(key);
            inFlightScopes.delete(key);
          }
        }
      },
      (err: unknown) => {
        if (inFlightPromises.get(key) === reactPromise) {
          inFlightPromises.delete(key);
          inFlightScopes.delete(key);
        }
        const error = err instanceof Error ? err : new Error(String(err));
        reactPromise.status = 'rejected';
        reactPromise.reason = error;
        if (
          !(loaderScope === 'private' && requestEpoch !== externalScopeEpoch) &&
          (baseWriteGen.get(key) ?? 0) === reqGen
        ) {
          const latestEntry = entries.get(key);
          if (latestEntry?.status === 'resolved') {
            latestEntry.isRevalidating = false;
            latestEntry.lastRevalidateErrorAt = performance.now();
          } else {
            setEntryError(key, error);
          }
        }
        throw error;
      },
    );

    reactPromise = fetcherPromise as Promise<TData> & {
      status?: 'pending' | 'fulfilled' | 'rejected';
      value?: TData;
      reason?: unknown;
    };
    reactPromise.status = 'pending';

    inFlightPromises.set(key, reactPromise);
    inFlightScopes.set(key, loaderScope);
    return reactPromise;
  }

  function clearInitialRevalidateSkips(): void {
    skipInitialRevalidateKeys.clear();
  }

  function checkAndRevalidateIfStale<TArgs, TData>(
    loader: LoaderClientProxy<TArgs, TData>,
    args: TArgs,
    key: CacheKey,
  ): void {
    const entry = entries.get(key);
    if (!entry) {
      return;
    }
    if (skipInitialRevalidateKeys.has(key)) {
      return;
    }
    if (entry.isRevalidating || inFlightPromises.has(key)) {
      return;
    }
    if (entry.lastRevalidateErrorAt > 0 && performance.now() - entry.lastRevalidateErrorAt < 5000) {
      return;
    }
    if (performance.now() >= entry.staleAt) {
      entry.isRevalidating = true;
      void getOrCreatePromise(loader, args, key).catch(() => {});
    }
  }

  function setEphemeralControlEnvelope(key: CacheKey, envelope: ControlEnvelope): void {
    const promise = createFulfilledThenable(envelope);
    ephemeralControlEnvelopes.set(key, { envelope, promise });
    pendingSuspendedEntries.delete(key);
    const inFlight = inFlightPromises.get(key) as
      | (Promise<unknown> & {
          status?: string;
          value?: unknown;
          __resolve?: (value: unknown) => void;
        })
      | undefined;
    if (inFlight?.__resolve) {
      inFlight.status = 'fulfilled';
      inFlight.value = envelope;
      inFlight.__resolve(envelope);
      inFlightPromises.delete(key);
      inFlightScopes.delete(key);
    }
    notifySubscribers(key);
  }

  function fetch<TArgs, TData>(
    loader: Loader<TArgs, TData>,
    args: TArgs,
    opts?: { force?: boolean; isPrefetch?: boolean },
  ): Promise<TData> {
    const key = getMemoizedKey(loader.id, args);
    if (opts?.force) {
      ephemeralControlEnvelopes.delete(key);
    }
    const entry = entries.get(key);
    if (!opts?.force && entry && entry.status === 'resolved' && performance.now() < entry.staleAt) {
      return Promise.resolve(entry.snapshot.data as TData);
    }
    return getOrCreatePromise(loader, args, key, { isPrefetch: opts?.isPrefetch });
  }

  function prefetch<TArgs, TData>(loader: Loader<TArgs, TData>, args: TArgs): Promise<void> {
    return fetch(loader, args, { isPrefetch: true }).then(
      () => undefined,
      () => undefined,
    );
  }

  function subscribe<TArgs>(
    loader: Loader<TArgs, unknown>,
    args: TArgs,
    listener: () => void,
  ): () => void {
    const key = getMemoizedKey(loader.id, args);
    return subscribeKey(key, listener);
  }

  const client: CacheClient = {
    getEntry,
    getData,
    setData,
    fetch,
    prefetch,
    invalidate,
    subscribe,
  };

  return {
    ...client,
    getMemoizedKey,
    getSnapshot,
    subscribeKey,
    getOrCreatePromise,
    checkAndRevalidateIfStale,
    clearInitialRevalidateSkips,
    applyOptimistic,
    applyActionSuccess,
    addRevisionToken,
    getRevisionTokenForTags,
    touchEntry,
    setEntryData,
    setEntryError,
    clearErrorEntries,
    setEphemeralControlEnvelope,
    clearPrivateCache,
    getUserScope,
    setUserScope,
    hydrateUserScope,
    subscribeUserScope,
    setSuspendOnMissing,
    getBatchScheduler: () => defaultBatchScheduler,
    getActionTargetKeys,
    trackHoistedKeys,
    isHoistedKey,
    markUnhoistedKey,
    getUnhoistedKeys,
    dumpInitialData,
  };
}
