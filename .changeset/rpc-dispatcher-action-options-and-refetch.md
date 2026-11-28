---
"reknew": patch
---

Forward `maxBodyBytes` and `resolvePostActionContext` through `handleRpcRequest`, and allow zero-argument loaders without `cacheTag` to auto-refetch when invalidated by bare loader key.
