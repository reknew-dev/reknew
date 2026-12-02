---
"reknew": patch
---

Register `preloadLoaders` entries in `trackHoistedKeys` during hydration/navigation and record them accurately in CSR debug telemetry so preloaded route loaders are not flagged as `[waterfall: unhoisted]`.
