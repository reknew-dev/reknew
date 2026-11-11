---
'reknew': patch
---

Align client telemetry clock with monotonic `performance.now()` in `createLoaderDebugEntry` to eliminate false `SWR | ttl: 0s` reports on fresh in-memory cache entries. Additionally, update `hydrateClient` to resolve initial route loader arguments and initialize hoisted keys in `DataCache` so that `[Hydrate]` telemetry logs accurate remaining TTLs and arguments.
