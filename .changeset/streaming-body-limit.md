---
"reknew": patch
---

Stream request bodies incrementally with `readTextWithLimit` in `handleAction` and `handlePrivateBatch`, cancelling oversized chunked streams immediately with `413 Payload Too Large` to prevent OOM DoS.
