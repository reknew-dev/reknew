---
"reknew": patch
---

Preserve existing cached data when `setData` or `applyOptimistic` updaters return `undefined`, and allow `status: 200` loader responses with `data: undefined` to resolve cleanly.
