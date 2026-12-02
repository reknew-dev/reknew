---
"reknew": patch
---

Resolve `DataCache.refetchEntryWithGuards` in-flight promises with actual loader data and synchronize React 19 `TrackedThenable` properties (`status`, `value`, `reason`) for concurrent fetches.
