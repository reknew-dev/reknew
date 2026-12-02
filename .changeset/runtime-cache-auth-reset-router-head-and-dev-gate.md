---
'reknew': patch
---

Retain switched-user `private-batch` updates across `userScope` changes, clear `ephemeralControlEnvelopes` in `clearErrorEntries` and `clearPrivateCacheInternal`, clean up `inFlightScopes` on `setEntryError`, reject non-200 `304` fallback responses, remove action overlays atomically in `applyActionSuccess` and non-executor `useAction` calls, prevent `isNavigating` lock on same-route `navigate`/`popstate`, validate `preloadImages` URL schemes, and harden `isUnsafeMetaRefresh` parsing.
