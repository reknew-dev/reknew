---
'reknew': patch
---

Add evicted sequence floor watermarks to `ServerMemoryCache`, separate `invalidatedKeys` from `invalidatedTags` using shared `loader-key` helpers, deduplicate defaulted active loaders in `action-handler`, and standardize `Host` header fallback priority.
