---
'reknew': patch
---

Unify the shared `serverMemoryCache` JSON payload format between `ssr-handler` and `public-loader` so CSR hits preserve `etag` and `tags`, align SSR `serverStaleTime` defaults (`300_000`) and skip `<= 0` cache reads, enforce `public` `RequestContext` and thrown-envelope handling during HYBRID PPR shell generation, fall back to DYNAMIC SSR when a mixed route uses a private `head.loader`, skip caching expired/zero-TTL HYBRID PPR shells, and inject `remainingTtlMs` into `#__REKNEW_CACHE__`.
