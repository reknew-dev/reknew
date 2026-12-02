---
"reknew": patch
---

Inherit active middleware sessionUser, locals, and requestId in Vite dev server RPC handlers, isolate public loader RPC requests from session resolution, and merge and forward `ReknewConfig.server` hooks across Vite dev SSR, API routes, and RPC endpoints.
