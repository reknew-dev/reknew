---
"reknew": patch
---

Defer `getSessionUser` evaluation on pure-public SSR cache misses and API routes unless lazily requested, wrap 500 `error.tsx` renders in `<RouterRoot>`, isolate `SHELL` route `head.resolve` in `publicShellCtx`, and forward CSP nonces to 404 head scripts.
