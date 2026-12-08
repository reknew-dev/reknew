---
'reknew': minor
---

Evaluate `getSessionUser` lazily via `RequestContext.resolveSessionUserAsync` and expose `MiddlewareContext.resolveSessionUser()` to eliminate redundant session lookups on static routes.
