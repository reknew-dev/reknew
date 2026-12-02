---
"reknew": patch
---

Unify runtime/server singletons, fix published `.d.ts` consumer compatibility, and preserve `node:` specifiers:
- Share `DataCacheContext` and `AsyncLocalStorage` via `globalThis` `Symbol.for` registries so `reknew`, `reknew/server`, and `reknew/vite` share identical runtime contexts across bundled entrypoints.
- Import `ComponentType` from `react` in `reknew/types`, remove global `ImportMeta` augmentation that conflicted with `vite/client`, replace `magic-string`'s `SourceMap` in public `TransformResult` with `SourceMapLike`, and declare optional `vite` in `peerDependencies`.
- Preserve `node:` specifiers (`removeNodeProtocol: false`) in `tsup` outputs.
