---
"reknew": patch
---

Ensure Vite dev middleware verifies `finalResponse` `Content-Type` is `text/html` (and not `HEAD` or `304`) before injecting dev head scripts, preventing script injection into non-HTML middleware responses.
