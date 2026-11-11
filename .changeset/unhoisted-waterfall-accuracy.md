---
'reknew': patch
---

Exclude background prefetch requests from unhoisted waterfall detection to prevent prefetch cache warming from flagging loaders as unhoisted. Align active loader registration cleanup with `useLayoutEffect` to prevent unmounted previous route loaders from leaking into subsequent CSR route diagnostics.
