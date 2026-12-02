---
"reknew": patch
---

Add the `/* @vite-ignore */` directive to the optional `sharp` dynamic import in `image-handler.ts` to suppress Vite `vite:import-analysis` warnings during SSR module analysis.
