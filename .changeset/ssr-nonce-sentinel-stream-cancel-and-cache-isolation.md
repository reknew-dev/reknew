---
'reknew': patch
---

Unify cached SSR HTML template sentinel serialization to prevent wildcard nonce replacement, cancel the locked stream reader with an `AbortController` signal, enforce `private, no-store` on personalized HYBRID/DYNAMIC HTML responses, isolate public loader/head evaluation in a credential-free context, and skip HTML caching on `<Suspense>` render errors.
