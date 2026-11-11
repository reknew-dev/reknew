---
'reknew': minor
---

Coordinate multi-Suspense streaming selective hydration and in-flight promise resolution. Fulfill pending loader promises when data arrives via `__REKNEW_PUSH__`, propagate loader TTL metadata (`serverRemainingTtlMs`, `staleTime`) through stream queues, and add dynamic `setSuspendOnMissing` control to `DataCache` and `hydrateClient`.
