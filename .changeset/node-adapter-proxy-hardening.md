---
"reknew": patch
---

Synchronize the `Host` header from `X-Forwarded-Host` and validate `X-Forwarded-Proto` when `trustProxy` is enabled in the Node.js adapter, block hidden dotfiles except `.well-known` in static asset serving, and guard unhandled errors in `createNodeHandler`.
