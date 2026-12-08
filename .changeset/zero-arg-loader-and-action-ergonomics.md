---
"reknew": minor
---

Export `OptionalArgsTuple<TArgs>` from `reknew/types` and allow calling `loader.read()`, `await loader()`, `useLoaderData()`, `action()`, and `useAction().execute()` without arguments when `TArgs` is `void`, `undefined`, `unknown`, `{}` / `Record<string, never>`, or an all-optional object schema, with automatic empty-object schema fallback when `undefined` is supplied at runtime.
