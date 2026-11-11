---
'reknew': patch
---

Compute real-time remaining TTL for static full-page HTML and hybrid PPR shell SSR cache hits based on `createdAt + ttlMs - Date.now()`. Response `Cache-Control` header `s-maxage` and debug logger `ttlSeconds` (along with individual public loader cache remaining TTLs) now accurately reflect elapsed time upon cache hits instead of statically reporting initial TTLs.
