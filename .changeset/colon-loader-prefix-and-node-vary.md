---
"reknew": patch
---

Use canonical key parsing when extracting loader prefixes for `loaderId` values containing colons in `createKvCacheAdapter` and `createVercelPlatformAdapter`, and emit `Vary: Accept-Encoding` for compressible Node.js static assets even when served uncompressed.
