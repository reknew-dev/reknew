---
'reknew': patch
---

Bound `deletedKeySeq` and `invalidatedTagSeq` maps in `ServerMemoryCache` to 5,000 entries and clear them on `clear()`, evaluate `loader.options.cacheTag` in `invalidate(loader, args)`, and align `action-handler` `memoryCache.set` keys with schema-validated arguments and direct loader/key invalidation matching.
