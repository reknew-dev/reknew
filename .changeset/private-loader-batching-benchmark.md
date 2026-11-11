---
'reknew': minor
---

Enhance `BatchScheduler` with detailed response resolution (`scheduleDetailed`) and configurable fallback window options (`batchSchedulerOptions`). Coalesce dynamic unhoisted private loader cache misses into single batch requests, measure 4ms batch window efficiency and latency savings over waterfalls, and preserve `etag`, `tags`, and `304 Not Modified` status.
