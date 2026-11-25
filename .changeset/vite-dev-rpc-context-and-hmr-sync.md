---
'reknew': patch
---

Forward parsed `Cookie` and request `Headers` as `contextInit` to dev RPC handlers, clear `devMemoryCache` and invalidate route/virtual modules on watcher changes, skip `ssrLoadModule` on static asset requests, expose `cache.enableLocalCache` in `ReknewConfig`, align dev SSR `userScopeSecret` fallback, preserve multi-value `Set-Cookie` headers, and enforce first-wins duplicate cookie parsing.
