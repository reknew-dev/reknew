---
'reknew': minor
---

Implement unhoisted dynamic loader detection and waterfall diagnostics for both SSR streaming and CSR navigation. Hoisted loaders defined at the route boundary are tracked, while late dynamic loaders executed during React component render via `.read()` / `useLoaderData()` are automatically flagged and annotated with `[waterfall: unhoisted]` in server and client debug terminal logs.
