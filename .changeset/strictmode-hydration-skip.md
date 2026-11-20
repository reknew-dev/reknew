---
'reknew': patch
---

Retain post-hydration `staleTime: 0` revalidation skips across React 19 `<StrictMode>` double effects and sibling subscribers until explicitly cleared via `DataCache.clearInitialRevalidateSkips()` on CSR navigation (`navigate` and `popstate`) or window focus revalidation (`visibilitychange`).
