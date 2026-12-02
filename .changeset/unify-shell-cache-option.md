---
"reknew": minor
---

Unify `disableShellCache` and `disableShellStreaming` options into a single `shellCache?: 'all' | 'static-only' | 'off'` (`SsrShellCacheMode`) option across `ReknewConfig`, `SsrHandlerOptions`, `ReknewServerOptions`, and `ReknewPluginOptions`.
