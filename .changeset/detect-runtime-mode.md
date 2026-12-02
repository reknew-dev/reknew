---
"reknew": minor
---

Add Web Standards `detectRuntimeMode()` (`reknew/server`) to auto-detect `'stateful'` vs `'serverless'` deployments (via `REKNEW_MODE`, serverless platform variables, and Worker runtime detection) and automatically configure default in-memory caching and `REKNEW_SECRET` defaults in `createRequestHandler`.
