---
"reknew": patch
---

Detect route-boundary suspension during `SHELL` SSR generation, fall back safely to `DYNAMIC` SSR without caching an empty shell, and emit a diagnostic `[reknew]` warning.
