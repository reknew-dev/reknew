---
"reknew": patch
---

Protect security and protocol response headers in `mergeContextResponseHeaders`, guard against post-flush cookie/header mutations via `markHeadersSent()`, merge `requestContext` headers into `notFound()` and private buffered fallback responses, and emit `STATIC` `304` telemetry logs.
