---
"reknew": patch
---

Emit idiomatic `Vercel-CDN-Cache-Control` headers (`public, s-maxage=...[, stale-while-revalidate=...]`) without redundant `max-age=0` in `createVercelPlatformAdapter`, while preserving `max-age=0` on browser `Cache-Control`.
