---
'reknew': patch
---

Skip `memoryCache` and `updatedLoaders` writes when a refetched loader returns a Control Envelope (`redirect`, `notFound`, `error`), isolate post-mutation private loader refetching into a fresh `RequestContext`, validate `handleAction` payloads against null or non-array `activeLoaders`, clamp negative telemetry TTLs, and fall back to `schema.parse(undefined)` for zero-arg schema loaders.
