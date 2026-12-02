---
'reknew': patch
---

Forward `secrets` from `handleRpcRequest` to `handleAction` (with default dev secrets in Vite dev server), unify SSR loader argument resolution with `resolveLoaderArgs` across all SSR modes, emit `Age` headers and real-time remaining `serverStaleTime` on `handlePublicLoader` memory cache hits (parsed by the client `defaultPublicFetcher`), and convert `handleAction` telemetry `ttlSeconds` to seconds while refreshing `memoryCache` for re-executed `public` loaders.
