---
"reknew": patch
---

Unify Web Crypto HMAC `userScope` derivation across SSR, Edge/Node adapters, and Vite dev RPC endpoints so `getSessionUser` + `secrets` produce identical `hmac_*` scopes without logout/reload loops.
