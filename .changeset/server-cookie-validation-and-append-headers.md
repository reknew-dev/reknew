---
"reknew": patch
---

Validate `Set-Cookie` attributes (`path`, `domain`, `maxAge`, `expires`) in `serializeSetCookie` and preserve existing response headers when merging `appendResponseHeader` entries in `mergeContextResponseHeaders`.
