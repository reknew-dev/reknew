---
"reknew": patch
---

Harden `renderHeadElements` and `<Image placeholder="reuse">`:
- Block `on*` event-handler attributes in `renderHeadElements`, ignore `null`/`undefined` values, coerce primitive attribute values safely, and skip empty strings in `preloadImages`.
- Normalize `src` and `PerformanceResourceTiming` URLs via `new URL` so `<Image placeholder="reuse">` avoids self-matching and prefix collisions, escapes CSS `url()` values, resets loaded state on `src` changes, and clears placeholder styling immediately for already-complete cached images.
