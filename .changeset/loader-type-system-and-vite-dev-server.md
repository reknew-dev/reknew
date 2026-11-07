---
"reknew": minor
---

Enhance loader-centric type system and integrate Vite dev server SSR and RPC middleware:
- Implement Loader-as-Spec parameter inference (`InferRouteParams<TArgs>`, `LoaderArgs<L>`, `LoaderData<L>`) enabling automatic route parameter typing and zero-boilerplate metadata creation with `createHead(loader, ...)` overloads.
- Allow optional and omitted arguments for parameterless loaders and actions in `.read()` and `.execute()`.
- Support `undefined` return values in `cache.setData` updaters as safe no-ops without corrupting cache state.
- Integrate full-stack SSR and RPC middleware into Vite dev server via `configureServer`, allowing example and application projects to run seamlessly out of the box with `pnpm dev`.
- Unify React Context singletons across package boundaries and isolate client bundle from Node built-ins (`async_hooks`).
- Validate example applications in root TypeScript compilation and add regression tests for dev server SSR.

