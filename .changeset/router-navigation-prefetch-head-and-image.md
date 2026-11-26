---
'reknew': patch
---

Sync head metadata after lazy route resolution, prevent failed preloadChunk calls from polluting loadedChunks, handle external/relative/hash URLs safely in Link and navigate, isolate zero-stale prefetch cooldowns per DataCache, and harden Head URL scheme filtering and Image reuse/URL construction.
