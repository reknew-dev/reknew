---
'reknew': patch
---

Allow `ws:`/`wss:` in default Vite dev CSP when `connect-src` is omitted, preserve `window.location.search` in `virtual:reknew/client-entry`, disable HTML caching on dev 404 responses, harden streaming `<head>` injection for split UTF-8 chunks and `content-length` removal, normalize protocol-relative request URLs, add optional `dev.getSessionUser`/`dev.resolveUserScope` hooks, and reject non-call `reknew/server` references and dynamic `serverLoader` options at compile time.
