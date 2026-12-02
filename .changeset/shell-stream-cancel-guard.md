---
"reknew": patch
---

Guard `shellStream` controller in `ssr-handler` against enqueuing chunks or closing after client stream cancellation.
