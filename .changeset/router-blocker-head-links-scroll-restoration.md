---
"reknew": patch
---

Intercept browser `popstate` navigations and preserve `{ replace }` options in `useBlocker`, deduplicate unmanaged SSR `<link>` elements during client head synchronization, and manage `window.history.scrollRestoration = 'manual'` while `RouterRoot` is mounted.
