---
'reknew': patch
---

Apply `userScope` transitions before `applyActionSuccess` in `useAction` so newly returned private loader updates on login/logout are preserved, deduplicate `activeLoaders` using normalized canonical cache keys (`loaderId:canonicalArgs`), preserve `scope` metadata in SSR `initialCache` and `DataCacheProvider`, and unify SSR/PPR/DataCache entries onto single canonical `loaderId:args` keys without bare-key aliases.
