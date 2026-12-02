---
"reknew": patch
---

Isolate streamed `__REKNEW_PUSH__` and `#__REKNEW_CACHE__` control envelopes (`error`, `redirect`, `notFound`) from permanent resolved cache entries via `setEphemeralControlEnvelope` and `setEntryError` so error boundaries recover cleanly on retry.
