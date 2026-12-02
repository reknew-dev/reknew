---
'reknew': patch
---

Unify `RouteManifest` component types without the `React.` namespace prefix, fix `AppRoutePath` duplicate identifier errors across `.reknew/routes.d.ts` via `ReknewRouteConfig`, rank required catch-all routes before optional catch-all routes, align 2-arg `createHead` hoisting `argsSource` to `'params'`, and add a typed `useParams<P>()` overload.
