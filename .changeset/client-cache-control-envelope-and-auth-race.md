---
"reknew": patch
---

Harden client `DataCache`, `useLoaderData`, `useAction`, and `DataCacheProvider` against control envelope caching and auth scope races:
- Avoid persisting control envelopes (`redirect`, `notFound`, `error`) into `DataCache` entries during `getOrCreatePromise` so prefetch and route revisits re-fetch cleanly.
- Track external `userScope` changes via an epoch counter to discard delayed `private-batch` responses after mid-flight logout/login, and prune deleted private keys from `inactiveKeys`.
- Use silent `hydrateUserScope` on initial static-tab `private-batch` sync while broadcasting explicit `useAction` `userScope` transitions across tabs even from static SSR pages.
- Clear remaining optimistic overlays when `ActionResponsePayload` actions succeed, resolve `suspendOnMissing` in-flight promises in `applyActionSuccess`, and support colons in `loaderId` when parsing target keys.
