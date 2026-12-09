---
"reknew": patch
---

Dynamically resolve `@vercel/nft` via a runtime segment helper in `emitVercelBuildOutput` so `@vercel/nft` and its AST/glob dependencies are excluded from Vercel serverless function bundles.
