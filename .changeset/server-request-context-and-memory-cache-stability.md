---
"reknew": patch
---

Stabilize server request-context `memoizedFetch`, `serverLoader` scope propagation, and `ServerMemoryCache.fetchOrSet`:
- Replace `Request` headers when `fetchInit.headers` is provided, bypass shared `fetchCache` when `fetchInit.signal` is set, evict failed promises from `fetchCache`, and clone null-body statuses (`101`, `204`, `205`, `304`) safely.
- Enter `subCtx` via `runWithRequestContext` before invoking `ctx.memoizeLoader` in `serverLoader` so loader scope metadata and sync throws are captured accurately.
- Deduplicate concurrent `fetchOrSet` calls in `inFlightMap` before calling `storeAdapter.get` and guard `inFlightMap.delete` against `clear()` races.
