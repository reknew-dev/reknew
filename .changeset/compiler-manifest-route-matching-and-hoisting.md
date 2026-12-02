---
'reknew': patch
---

Order more specific nested catch-all routes before shorter ones, use non-greedy catch-all regex capture to exclude trailing slashes, deduplicate hoisted loaders by canonical `loaderId`, resolve metadata for same-file and re-exported loaders, and prefer `hoisted.loaderId` lookup during dev SSR.
