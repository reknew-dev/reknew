---
"reknew": patch
---

Record deletion sequence numbers for matching in-flight keys in `ServerMemoryCache.deleteByPrefix` to prevent stale `fetchOrSet` writes.
