---
'reknew': patch
---

Fix `ServerMemoryCache` `evictedDelSeqFloor` false-positive staleness by comparing against `startSeq`, guard `storeAdapter.set` against expired/zero-TTL entries, and add `deleteByPrefix` support.
