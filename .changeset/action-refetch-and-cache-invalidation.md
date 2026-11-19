---
'reknew': patch
---

Fix `DataCache.invalidate(tag)` to parse original arguments from cache keys and preserve `staleTime`/`gcTime`/`tags`. Fix `applyActionSuccess` to refetch active invalidated entries via `effectiveFetcher` and preserve loader `scope`/`staleTime` metadata. Prioritize optimistic overlay targets, mounted loaders, and cached entries in `useAction` while enforcing the 10-loader payload cap, re-execute zero-arg tag-matching server loaders in `handleAction`, and enforce `public` loader `staleTime: 0` revalidation semantics while skipping initial post-hydration mount revalidation.
