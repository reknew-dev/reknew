---
"reknew": patch
---

Emit `__notFound: true` in SSR 404 cache payloads, export `isInitialNotFound`, preload 404 layout and not-found chunks in `virtual:reknew/client-entry`, and initialize `RouterRoot` directly in route not-found mode when `initialNotFound` is true.
