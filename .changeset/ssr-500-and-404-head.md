---
'reknew': minor
---

Return HTTP 500 with `Cache-Control: private, no-store, no-cache` when SSR route boundaries catch fatal errors outside `<Suspense>`, render route/root `error.tsx` on server crashes, and support `notFoundHead` metadata on 404 responses with a `<meta name="robots" content="noindex"/>` default.
