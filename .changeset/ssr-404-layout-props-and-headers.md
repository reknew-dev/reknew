---
"reknew": patch
---

Pass `{ params, searchParams }` props to 404 layout components in `renderNotFoundHtmlResponse` and merge `effectiveCtx` response headers after rendering completes so cookies set by `rootLayout` loaders are included.
