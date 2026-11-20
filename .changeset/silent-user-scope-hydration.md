---
'reknew': patch
---

Add silent `hydrateUserScope` on `DataCache` for SSR and streaming Hybrid PPR hydration without triggering auth change listeners or purging private entries, omit `userScope` from shared `STATIC` and `HYBRID` PPR HTML shells while streaming per-request `__reknew_userScope__` for both guests and authenticated users, and harden test coverage for `buildId` hydration and bidirectional `localStorage` auth synchronization.
