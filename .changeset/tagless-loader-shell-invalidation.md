---
"reknew": patch
---

Attach internal synthetic loader and key tags to cached SSR shells and invalidate them automatically when `invalidate(loader)` is called even without explicit `cacheTag` options.
