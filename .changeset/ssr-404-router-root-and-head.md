---
"reknew": patch
---

Wrap SSR 404 HTML responses in `RouterRoot` with a `serverCache` fetcher for `rootLayout` and `notFound` loaders, serialize resolved entries into `#__REKNEW_CACHE__`, and return empty bodies on `HEAD` requests.
