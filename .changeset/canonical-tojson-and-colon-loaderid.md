---
"reknew": patch
---

Unwrap `toJSON()` before `undefined`/`function`/`symbol` checks in `canonicalJson`, and use `isFullCacheKey` in `action-handler` and `DataCache` so bare invalidations of colon-containing `loaderId`s properly invalidate parameterized cache entries.
