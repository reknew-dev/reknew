---
"reknew": patch
---

Harden revision-token verification order and public/private loader request handling:
- Add RFC 4648 base64url padding in the `atob` fallback and validate numeric expiration strings.
- Verify HMAC-SHA256 signatures before checking token expiration and enforce non-empty tag intersection when `loaderTags` is provided.
- Skip revision-token bypass in the public loader handler when a loader defines no cache tags.
- Key private-batch responses by raw request args for schema-defaulted loaders, isolate schema and public-scope errors, ignore malformed items, and bypass 304 ETag matching for control envelopes.
