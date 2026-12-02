---
"reknew": patch
---

Intercept `RedirectEnvelope` and `NotFoundEnvelope` in `renderToReadableStream` `onError` during standard SSR so component-thrown and unhoisted `redirect()`/`notFound()` return HTTP `302`/`404` responses without logging `console.error`.
