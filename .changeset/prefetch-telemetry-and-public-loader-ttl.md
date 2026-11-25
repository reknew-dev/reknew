---
'reknew': patch
---

Release `PrefetchQueue` keys on task settlement so subsequent hovers after TTL expiry or invalidation re-prefetch, make `DataCache.prefetch` return a `Promise<void>` for accurate pre-fetch telemetry status (`HIT`/`SWR`/`MISS`) and individual loader timings while skipping duplicate intent chunk preloads, and compute `Age`/remaining TTL on `handlePublicLoader` `fetchOrSet` hits while bypassing `memoryCache` when `serverStaleTime <= 0`.
