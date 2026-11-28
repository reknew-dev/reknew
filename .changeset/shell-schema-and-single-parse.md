---
"reknew": patch
---

Enforce `schema.parse()` inside `SHELL` private loader error boundaries before handler execution, eliminate duplicate `head.loader` / `publicLoader` schema parsing, and attach synthetic loader/key tags to `SHELL` `head.loader` entries.
