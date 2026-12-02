---
"reknew": patch
---

Guard `suspendOnMissing` auto-activation on `document.readyState === 'loading'` and defensively release `suspendOnMissing` when CSR navigation starts.
