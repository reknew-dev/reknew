# Core Concepts

`reknew` separates **server data functions** from **React UI components** instead of splitting your component tree with `'use client'` and `'use server'` directives.

---

## 1. `serverLoader`

Declare server-side data queries with `serverLoader(handler, options)`. At build time, `reknew` strips the handler body and server-only imports from client bundles, leaving a lightweight client proxy.

```ts
import { createTag, serverLoader } from 'reknew';
import { z } from 'zod';
import { db } from './db.server';

export const ArticleTag = createTag((id: string) => `article:${id}`);

export const articleLoader = serverLoader(
  async ({ postId }) => {
    return await db.post.findUniqueOrThrow({ where: { id: postId } });
  },
  {
    scope: 'public',
    schema: z.object({ postId: z.string() }),
    cacheTag: ({ postId }) => [ArticleTag(postId)],
    serverStaleTime: 300_000,
    staleTime: 30_000,
    gcTime: 300_000,
    revalidateOnFocus: true,
  },
);
```

### Options

- **`scope`**: `'public'` (shared CDN & server memory cache, no cookies/headers/session access allowed) or `'private'` (default, per-user, batched via `POST /_reknew/private-batch`).
- **`schema`**: Runtime validator (compatible with Zod and custom `{ parse(data): TOutput }` schemas, including separate input/output types for `.default()`).
- **`cacheTag`**: Returns typed `CacheTag[]` created via `createTag(...)` for surgical server and client invalidation.
- **`serverStaleTime`**: Server memory and CDN `s-maxage` TTL in milliseconds (`public` loaders only, default `300_000`).
- **`serverSwrTime`**: Optional CDN `stale-while-revalidate` window in milliseconds for this `public` loader (`STATIC` routes default to `ssr.staleWhileRevalidateMs`, `60_000`ms).
- **`staleTime`**: Client `DataCache` freshness duration in milliseconds using `performance.now()` (default `0`).
- **`gcTime`**: Time in milliseconds to retain inactive entries after all subscribers unmount (default `300_000`).
- **`revalidateOnFocus`**: Revalidates stale active loaders when the browser tab becomes visible (default `true`, 300ms debounce).

### Reading Data in Components

Call `loader.read(args)` directly inside any React component or custom hook. When a loader takes no required arguments (zero-arg handler, empty object schema, or a schema whose fields all have defaults), you can omit the argument and call `loader.read()`:

```tsx
export function ArticleView({ postId }: { postId: string }) {
  const article = articleLoader.read({ postId });
  const posts = postsLoader.read();
  return (
    <div>
      <h1>{article.title}</h1>
      <p>Total articles: {posts.length}</p>
    </div>
  );
}
```

During SSR, `loader.read()` reads synchronously from the request-scoped `DataCache`. On the client, it subscribes via `useSyncExternalStore` and suspends with React 19's `React.use(promise)` on cache misses.

> **Rules of Hooks:** `loader.read()` invokes React hooks internally (`useLoaderData`). Always call it at the top level of a React component or custom hook—never inside conditionals, loops, or event handlers (use `useCache().fetch()` in event handlers). If you use strict hook linters or React Compiler that require a `use*` prefix, call `useLoaderData(articleLoader, { postId })` or `useLoaderData(postsLoader)` directly—it has identical runtime behavior and compiler hoisting support.

---

## 2. `serverAction`, `useAction`, and `<Form>`

Declare server mutations with `serverAction(handler, options)`:

```ts
import { invalidate, serverAction } from 'reknew';
import { z } from 'zod';
import { db } from './db.server';
import { ArticleTag } from './article.server';

export const likeArticleAction = serverAction(
  async ({ postId }) => {
    await db.post.incrementLikes(postId);
    invalidate(ArticleTag(postId));
    return { ok: true };
  },
  { schema: z.object({ postId: z.string() }) },
);
```

Execute actions from React components with `useAction`:

```tsx
const { execute, isPending, data, error, reset } = useAction(likeArticleAction, {
  optimistic: ({ postId }, cache) => {
    cache.setData(articleLoader, { postId }, (prev) =>
      prev ? { ...prev, likeCount: prev.likeCount + 1 } : prev,
    );
  },
});
```

### Single-Flight Mutations & Key-Scoped Optimistic Overlays

When `invalidate(...)` is called inside a `serverAction`, the server immediately invalidates server caches and re-executes matching active loaders in the same HTTP round trip (`POST /_reknew/action/:actionId`). Key-scoped optimistic overlays prevent concurrent `GET` responses from clobbering optimistic UI before the action settles, and automatically roll back on failure.

### `FormData` & File Uploads

`serverAction` and `useAction` natively support `FormData` (`multipart/form-data`). You can submit `FormData` directly with `execute(formData)` or use `<Form>`:

```tsx
import { Form } from 'reknew';
import { uploadAvatarAction } from './avatar.server';

export function AvatarForm() {
  return (
    <Form action={uploadAvatarAction} encType="multipart/form-data">
      <input type="file" name="avatar" />
      <button type="submit">Upload</button>
    </Form>
  );
}
```

---

## 3. Control Envelopes (`redirect`, `notFound`)

Return or throw `redirect(location, status)` or `notFound()` from any loader or `createHead`:

- During **SSR**, `reknew` responds with HTTP `302` (or custom status) or renders your `not-found.tsx` component with HTTP `404`.
- During **CSR**, `RouterRoot` intercepts the envelope to perform a client redirect or render `not-found.tsx` without caching the envelope permanently.

---

## 4. `useCache` and `useHydrated`

- **`useCache()`**: Low-level access to the client `DataCache` (`getEntry`, `getData`, `setData`, `fetch`, `prefetch`, `invalidate`, `subscribe`).
- **`useHydrated()`**: Returns `false` during SSR and initial client hydration, then `true` after mount—useful for guarding pre-hydration interactions (`disabled={!isHydrated}`).

---

## 5. `<Link>`, `<Image>`, and `createHead`

- **`<Link to="..." prefetch="public | all | intent | none">`**: Default `'public'` prefetches route `.js` chunks and `public` loaders on viewport intersection (shared `IntersectionObserver`, max concurrency 2, respects `navigator.connection.saveData`), and prefetches `private` loaders and `preloadImages` on hover/touch. Router navigation automatically persists and restores scroll positions across `popstate` transitions via `sessionStorage`, and `useBlocker(shouldBlock)` guards unsaved forms with `proceed()`, `reset()`, and `beforeunload` protection.
- **`<Image>`**: Generates `1x, 2x` descriptors when `sizes` is omitted and responsive `w` descriptors when `sizes` is provided. `priority` calls React 19's `preload()` for `<head>` hoisting. Supports `/_reknew/image` built-in optimization or any custom `loader`.
- **`createHead`**: Declarative `<title>`, `titleTemplate` (default + `%s` pattern), `<meta>`, `<link>`, JSON-LD (`scripts: [{ type: 'application/ld+json', json: ... }]`), CSP nonce inline/external `scripts`, and `preloadImages`. Layouts and pages merge hierarchically (`layout` → nested `layout` → `page`), and `not-found.tsx` can also export `head` for custom 404 metadata.
