---
"reknew": patch
---

Eliminate duplicate `schema.parse()` executions when server handlers invoke pre-validated `serverLoader` and `serverAction` functions, enabling transforming schemas (`TInput !== TOutput`).
