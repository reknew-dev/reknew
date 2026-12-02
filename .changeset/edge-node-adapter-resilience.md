---
"reknew": patch
---

Guard Edge request handlers against unhandled exceptions with a safe `500` response, skip session/cookie/userScope resolution for public loader RPC requests, handle premature POST stream aborts in the Node.js adapter, and return `404` immediately for dotfiles without falling through to catch-all SSR routes.
