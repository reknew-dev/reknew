---
"reknew": patch
---

Populate `initialCache[task.cacheKey]` when standard SSR reuses a resolved `head.loader` result whose `rawArgs` differ from `head.getArgs`.
