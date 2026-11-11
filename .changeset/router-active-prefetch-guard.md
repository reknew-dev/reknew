---
'reknew': patch
---

Skip redundant prefetch in `<Link>` when pointing to current active route (matching `pathname` and `searchParams`). Ensure `executePrefetch` only tracks loaders matching the prefetch strategy, awaits their completion before emitting `[Prefetch]` telemetry, and correctly reports loader IDs over default function names.
