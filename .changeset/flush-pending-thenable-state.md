---
"reknew": patch
---

Synchronize React 19 Thenable `status`, `value`, and `reason` on stub promises when flushing pending suspended entries via `setSuspendOnMissing(false, { flushPending: true })`.
