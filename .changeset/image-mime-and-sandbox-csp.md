---
"reknew": patch
---

Reject non-image source MIME types with HTTP 415 Unsupported Media Type and enforce `Content-Security-Policy: default-src 'none'; sandbox` on all `/_reknew/image` responses.
