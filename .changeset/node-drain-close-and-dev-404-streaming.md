---
"reknew": patch
---

Resolve Node.js `sendWebResponse` backpressure drain waits when the socket closes prematurely, and route Vite dev 404 responses through the native `manifest.notFound` path with `sendStreamingDevHtmlResponse` for HMR/CSP parity.
