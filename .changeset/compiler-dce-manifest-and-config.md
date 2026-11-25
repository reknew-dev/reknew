---
'reknew': patch
---

Eliminate dead server-only declarations and unused imports in client AST transforms, normalize module IDs by stripping query parameters before hashing, compute deterministic hoisted loader signatures with `canonicalJson`, and wire full `reknew.config.*` options (`mode`, `cache`, `security`, `debug`), cookie parsing, config-load warnings, and dev RPC route module caching into the Vite plugin middleware.
