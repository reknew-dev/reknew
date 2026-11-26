---
'reknew': patch
---

Automatically coordinate `suspendOnMissing` during HYBRID PPR client hydration via `window.__REKNEW_PPR__` and `__reknew_stream_end__`, and flush any remaining unpushed suspended entries with `setSuspendOnMissing(false, { flushPending: true })`.
