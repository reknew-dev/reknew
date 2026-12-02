---
"reknew": minor
---

Add `setCookie`, `deleteCookie`, `setResponseHeader`, `appendResponseHeader`, and `getResponseHeaders` APIs to `RequestContext` (with `public` scope guard) and merge context response headers into `handleAction`, `handlePrivateBatch`, and personalized/streaming/redirect SSR responses.
