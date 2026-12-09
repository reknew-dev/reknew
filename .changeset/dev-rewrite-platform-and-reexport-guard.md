---
"reknew": patch
---

Re-resolve route manifests on middleware rewrites inside `createRequestHandler`, merge and forward `platform` adapters (including `platform.cacheStore`) in Vite dev server, and block client-side non-RPC or wildcard `.server` re-exports at compile time.
