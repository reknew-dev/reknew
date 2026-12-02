---
"reknew": minor
---

Scan `app/middleware.{ts,js}` in the compiler manifest, emit `manifest.middleware` in `virtual:reknew/server-manifest`, and integrate `runMiddleware` across Edge/Node adapters, SSR session resolution, and Vite dev server middleware.
