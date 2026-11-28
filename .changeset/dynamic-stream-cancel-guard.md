---
"reknew": patch
---

Guard `combinedStream` in `handleSsr` against post-cancel `controller.enqueue()` and `controller.close()` calls when a client cancels a `DYNAMIC` streaming SSR response mid-stream.
