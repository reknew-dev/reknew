---
'reknew': patch
---

Extract shared server loader-key helpers for schema-validated cache keys and tag evaluation, push `__reknew_userScope__` for unhoisted private loaders in serverless streaming SSR, and track unhoisted public cache hits without misclassifying responses as static HTML.
