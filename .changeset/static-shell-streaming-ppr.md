---
"reknew": minor
---

Support static HTML shell caching and single-stream Partial Prerendering (PPR) for mixed routes, rendering public loaders into static shells with `<Suspense>` fallback skeletons, serving shells immediately (0ms TTFB), and streaming private loader data via `window.__REKNEW_PUSH__` within the same HTTP response stream without cross-user leakage.
