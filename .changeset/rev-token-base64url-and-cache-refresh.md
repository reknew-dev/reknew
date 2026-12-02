---
"reknew": patch
---

Base64url-encode `userScope` in revision tokens to support dotted scopes (such as email addresses) and refresh `memoryCache` in `handlePublicLoader` when bypassing stale cache via a valid `rev` token.
