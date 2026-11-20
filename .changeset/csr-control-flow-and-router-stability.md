---
'reknew': patch
---

Throw `redirect()` and `notFound()` control envelopes from `useLoaderData` during CSR navigation, prevent `handlePublicLoader` from caching control envelopes, stabilize `RouterRoot` (`popstate` telemetry/hoisted keys, unkeyed outer layout error/suspense boundary with route-reset recovery, and reactive `DataCache` subscription for async `head.loader`), and preserve full cache metadata (`etag`, `tags`, `scope`, `staleTime`, `serverStaleTime`) for SSR and PPR `head.loader` entries.
