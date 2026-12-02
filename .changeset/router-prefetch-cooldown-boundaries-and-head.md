---
"reknew": patch
---

Harden `PrefetchQueue`, `RouterRoot`, and `createHead`:
- Add optional `cooldownMs` and generation-guarded `clear()` to `createPrefetchQueue` so queued callers resolve cleanly and stale tasks cannot corrupt new concurrency state.
- Unobserve `<Link>` elements once `IntersectionObserver` triggers viewport prefetch, deduplicate `preloadChunk()` across both `intent` and `viewport`, record `loadedChunks` only after `preloadChunk()` succeeds, add a 2s cooldown for `staleTime: 0` hover prefetches that bypasses on `invalidate()`, and report `chunkDuration` directly.
- Support compiled `LoaderClientProxy` objects in the 2-argument `createHead(loader, resolve)` overload, memoize route matching in `RouterRoot`, stabilize the `head` effect, and auto-fetch missing route-only `head.loader` data in CSR.
- Reset inner `RouteErrorBoundary` on search parameter changes, preserve shared layouts on page `notFound()`, clear `isNavigating` when error boundaries catch, and trigger hard reload in `onPopState` when `isReloadRequired()` is true.
