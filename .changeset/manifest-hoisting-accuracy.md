---
'reknew': patch
---

Improve static loader hoisting accuracy in `manifest-generator.ts` by removing the `endsWith('Loader')` heuristic, skipping TypeScript type-only imports/exports during module traversal, and requiring resolved loader modules on disk.
