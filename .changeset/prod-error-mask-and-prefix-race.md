---
"reknew": patch
---

Mask internal error messages as `Internal Server Error` in production `private-batch` and `SHELL` SSR responses, and track deleted prefixes in `ServerMemoryCache` to guard concurrent `storeAdapter.get` and `fetchOrSet` calls against `deleteByPrefix` races.
