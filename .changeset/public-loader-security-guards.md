---
'reknew': minor
---

Implement security guards for public loaders, including preventing sensitive authentication headers in `ctx.fetch()` and blocking unauthorized cross-site requests. Calls to `ctx.fetch()` with credentials (`Authorization`, `Cookie`, `Proxy-Authorization`, `X-Api-Key`, etc.) in `scope: 'public'` immediately throw `PublicLoaderSecurityError` with actionable developer guidance to prevent data leakage to shared caches. Adds configurable `preventCrossSite` (`Sec-Fetch-Site: cross-site`) and `requireReknewRequest` (`X-Reknew-Request: 1`) guards on `handlePublicLoader` and automatically attaches `X-Reknew-Request: 1` on client DataCache fetcher.
