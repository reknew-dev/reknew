---
"reknew": patch
---

Wrap lazy `notFound` and `error` boundary components in `<Suspense>`, wrap unmatched 404 views in `manifest.rootLayout` for SSR hydration parity, and preload `rootLayout` and `notFound` chunks in `virtual:reknew/client-entry`.
