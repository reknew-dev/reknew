---
'reknew': patch
---

Harden `handleAction` loader re-execution with a zero-argument arity safety guard (`acceptsZeroArgs`) for schema-less loaders, concurrent execution with per-loader failure isolation via `Promise.allSettled`, and consistent `300_000`ms default public `serverStaleTime` telemetry plus skipping `memoryCache` writes when `serverStaleTime <= 0`.
