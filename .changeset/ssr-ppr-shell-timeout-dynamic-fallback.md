---
'reknew': patch
---

Add `pprShellTimeoutMs` timeout guard to HYBRID PPR shell rendering so timed-out or aborted shells skip `shell:` caching and fall back cleanly to `DYNAMIC` SSR.
