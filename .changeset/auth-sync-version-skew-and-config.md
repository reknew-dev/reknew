---
'reknew': patch
---

Synchronize multi-tab authentication changes over `BroadcastChannel('__reknew_auth__')` (with `localStorage` fallback) without ping-pong loops, apply `userScope` updates from `/_reknew/private-batch` responses, propagate `buildId` and `X-Reload-Required: true` version skew signals across all default client fetchers, inject resolved `userScope` and `buildId` into SSR `#__REKNEW_CACHE__` payloads (and PPR streams), and auto-load `reknew.config.{ts,mts,mjs,js}` in the Vite plugin.
