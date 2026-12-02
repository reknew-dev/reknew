---
"reknew": patch
---

Propagate middleware `locals` (`set`/`get`) and `requestId` into downstream SSR, `private-batch`, and `serverAction` request contexts while keeping `scope: 'public'` contexts isolated.
