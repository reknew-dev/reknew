---
"reknew": patch
---

Block `virtual:reknew/server-manifest` in client builds, forward path aliases across recursive `ImportDeclaration` lookups in `manifest-generator`, sanitize `RouterRoot` `initialPath` when `cacheQueryAllowlist`/`cacheQueryIgnore` are configured, and record unhoisted `public` loaders in SSR waterfall telemetry.
