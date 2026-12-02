---
'reknew': patch
---

Bypass the local L1 cache by default when `storeAdapter` is provided to `createServerMemoryCache` (with opt-in via `enableLocalCache`), include normalized request headers in `ctx.fetch` memoization keys and use `getActiveScope()` in `memoizeLoader`, isolate partial loader failures in `handlePrivateBatch` and `createBatchScheduler`, and support UTF-8 tags with signature-first verification in `revision-token`.
