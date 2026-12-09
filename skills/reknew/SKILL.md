---
name: reknew
description: Build full-stack React 19 and Vite applications with the Reknew meta-framework using serverLoader, serverAction, app/ file routing, STATIC/SHELL/DYNAMIC streaming SSR, API routes, and middleware. Use whenever creating, editing, debugging, or deploying a Reknew project.
---

# Reknew Framework Skill

Reknew (`reknew`) is a React 19 + Vite meta-framework centered on declarative server data separation, automatic shell streaming, and ETag cache negotiation.

---

## 1. Anti-Hallucination Rules (Do NOT vs Do Instead)

LLMs often default to Next.js or Remix conventions. Follow these rules strictly:

| Do NOT (Wrong) | Do Instead (Reknew) |
| :--- | :--- |
| Add `'use client'` or `'use server'` directives | Write standard React 19 components; separate server code with `serverLoader()` and `serverAction()` |
| Import from `next/link`, `next/image`, `next/navigation`, `next/headers` | Import `Link`, `Image`, `Form`, `useRouter`, `useParams`, `useSearchParams` from `'reknew'`, and `getRequestContext` from `'reknew/server'` |
| Export `export async function loader()` or `action()` from `page.tsx` | Declare `serverLoader()` / `serverAction()` (typically in `*.server.ts`) and call `loader.read()` / `loader.read(args)` and `useAction(action)` in components |
| Call `loader.read()` inside `if`, loops, or event handlers (`onClick`) | `loader.read()` invokes React hooks internally (Rules of Hooks apply); call it only at component/hook top level, use `useCache().fetch()` in event handlers, or use `useLoaderData(loader, args)` if strict hook linters / React Compiler require a `use*` prefix |
| Put routes in `src/app/` or `src/pages/` | Put ALL route files exclusively in `<projectRoot>/app/`; `<projectRoot>/src/` is never scanned by the router |
| Use React 18 legacy patterns (`React.forwardRef`, `<Context.Provider>`, `throw promise`) | Use React 19 native APIs (plain `ref` prop, `<Context value={...}>`, `React.use()`) |
| Read cookies, headers, session user, or send `Authorization` in `scope: 'public'` loaders | Use `scope: 'private'` (or populate session in `app/middleware.ts` via `setSessionUser`) |
| Call a `scope: 'private'` loader at the top level of a mixed (`public` + `private`) route | Wrap the `private` loader consumer in a local `<Suspense fallback={...}>` so `SHELL` streaming caches the public shell |
| Import pure `*.server.ts` files (without `serverLoader`/`serverAction`), non-RPC exports from mixed `*.server.*` files, `node:*`, `reknew/server`, or `reknew/vite` in client components | Keep DB clients and non-RPC server utilities inside `serverLoader`/`serverAction` bodies, `app/**/route.ts`, or `app/middleware.ts` (all non-RPC `*.server.*` exports are stripped from client bundles) |
| Read sessions eagerly in `app/middleware.ts` for public/static routes | Call `await mwCtx.resolveSessionUser()` lazily only when auth is needed so `STATIC` routes pay zero session-lookup cost; use `mwCtx.rewrite()` for internal rewrites |
| Pass a custom `images.loader` function in `reknew.config.ts` expecting client hydration | Call `configureImages({ loader })` in a shared module executed on both server and client (e.g., top of `app/layout.tsx`) or pass `loader` directly to `<Image>` |
| Import JSON without import attributes in Edge entries | Use `import viteManifest from './dist/client/.vite/manifest.json' with { type: 'json' };` |

---

## 2. Subpath Exports

Always import from the exact subpath:

- **`reknew`** (client & shared): `serverLoader`, `serverAction`, `createTag`, `invalidate`, `redirect`, `notFound`, `useLoaderData`, `useAction`, `useCache`, `useHydrated`, `useRouter`, `useParams`, `useSearchParams`, `useBlocker`, `createHead`, `mergeHeadMetadata`, `configureImages`, `Link`, `Image`, `Form`
- **`reknew/server`** (server-only): `getRequestContext`, `createNodeHandler`, `createEdgeHandler`, `createRequestHandler`, `createVercelPlatformAdapter`, `createKvCacheAdapter`, `emitVercelBuildOutput`, `buildCspHeader`, `detectRuntimeMode`, `createServerMemoryCache`, `handleSsr`, `handleRpcRequest`, `handleApiRoute`, `handleImageRequest`, `PublicLoaderSecurityError`
- **`reknew/vite`** (Vite config only): default export `reknew(options?)`
- **`reknew/types`** (type-only): `ReknewConfig`, `Schema`, `ApiRouteContext`, `MiddlewareContext`, `NavigationBlocker`, `PlatformAdapter`, `KvCacheBackend`, `KvCacheAdapterOptions`, `VercelAdapterConfig`, `CspDirectives`, `DocumentShellConfig`, `RoutePreloadFunction`, `ServerCacheStoreAdapter`, `SsrShellCacheMode`, `CacheClient`, `OptionalArgsTuple`

---

## 3. File-Based Routing (`<projectRoot>/app/` Only)

| File | Role |
| :--- | :--- |
| `app/**/page.tsx` | Route UI component (receives `{ params, searchParams }`) |
| `app/**/layout.tsx` | Persistent nested layout (receives `{ children, params, searchParams }`) |
| `app/**/loading.tsx` | Optional route-level `<Suspense>` fallback |
| `app/**/error.tsx` | Route error boundary (receives `{ error, reset }`) |
| `app/**/not-found.tsx` | Route or root 404 boundary |
| `app/**/route.ts` | Non-HTML Web Standards API route (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`) |
| `app/middleware.ts` | Server-only HTTP middleware (`export default`, optional `export const config = { matcher }`) |

Segment conventions:
- `[id]` → `:id`
- `[...slug]` → `*slug`
- `[[...slug]]` → `*slug?`
- `(group)` → omitted from URL path

Do NOT define both `page.tsx` and `route.ts` at the same URL path (compile-time conflict error).

---

## 4. Automatic SSR Modes

Reknew chooses the SSR mode automatically from route loader scopes:

- **`STATIC`**: Only `scope: 'public'` loaders (or no loaders). Caches full HTML with per-request CSP nonce substitution, `ETag`, `Cache-Control: public, max-age=0, s-maxage=...`, and `Cache-Tag`.
- **`SHELL`**: Mix of `scope: 'public'` loaders and `<Suspense>`-wrapped `scope: 'private'` loaders. Serves the cached public HTML shell immediately (`X-Reknew-Shell: 1`) and streams private loader data via `window.__REKNEW_PUSH__` in the same HTTP stream.
- **`DYNAMIC`**: Only `scope: 'private'` loaders (or when `shellCache: 'off'` or a mixed route suspends at the route boundary).

---

## 5. Canonical Patterns

### Pattern A: `serverLoader`, `serverAction`, `createTag`, `invalidate`

```ts
// src/model/article.server.ts
import { createTag, invalidate, notFound, serverAction, serverLoader } from 'reknew';
import { getRequestContext } from 'reknew/server';
import { z } from 'zod';
import { db } from '../lib/db.server';

export const ArticleTag = createTag((postId: string) => `article:${postId}`);
export const ArticlesListTag = createTag(() => 'articles-list');

export const articleLoader = serverLoader(
  async ({ postId }) => {
    const post = await db.post.findUnique({ where: { id: postId } });
    if (!post) return notFound();
    return post;
  },
  {
    scope: 'public',
    schema: z.object({ postId: z.string() }),
    cacheTag: ({ postId }) => [ArticleTag(postId)],
    serverStaleTime: 300_000,
    staleTime: 30_000,
  },
);

export const currentUserLoader = serverLoader(
  async () => {
    const user = getRequestContext()?.getSessionUser<{ id: string; name: string }>();
    return user ?? null;
  },
  {
    scope: 'private',
    staleTime: 5_000,
  },
);

export const likeArticleAction = serverAction(
  async ({ postId }) => {
    await db.post.incrementLikes(postId);
    invalidate(ArticleTag(postId));
    invalidate(ArticlesListTag());
    return { ok: true };
  },
  { schema: z.object({ postId: z.string() }) },
);
```

### Pattern B: Mixed `SHELL` Page with `<Suspense>`, `createHead`, and Optimistic `useAction`

```tsx
// app/posts/[postId]/page.tsx
import { Suspense } from 'react';
import { createHead, useAction } from 'reknew';
import {
  articleLoader,
  currentUserLoader,
  likeArticleAction,
} from '../../../src/model/article.server';

export const head = createHead(
  articleLoader,
  ({ params }) => ({ postId: params.postId }),
  ({ data }) => ({ title: `${data.title} | Blog` }),
);

function UserGreeting() {
  const user = currentUserLoader.read();
  return <p>{user ? `Signed in as ${user.name}` : 'Guest'}</p>;
}

export default function PostPage({ params }: { params: { postId: string } }) {
  const article = articleLoader.read({ postId: params.postId });
  const { execute: onLike, isPending } = useAction(likeArticleAction, {
    optimistic: ({ postId }, cache) => {
      cache.setData(articleLoader, { postId }, (prev) =>
        prev ? { ...prev, likeCount: prev.likeCount + 1 } : prev,
      );
    },
  });

  return (
    <article>
      <Suspense fallback={<p>Loading user...</p>}>
        <UserGreeting />
      </Suspense>
      <h1>{article.title}</h1>
      <button type="button" disabled={isPending} onClick={() => onLike({ postId: params.postId })}>
        Like ({article.likeCount})
      </button>
    </article>
  );
}
```

### Pattern C: `FormData` File Upload Action & `<Form>`

```ts
// src/model/upload.server.ts
import { serverAction } from 'reknew';

export const uploadAvatarAction = serverAction(async (formData: FormData) => {
  const file = formData.get('avatar');
  if (!(file instanceof File)) {
    throw new Error('Missing file');
  }
  return { name: file.name, size: file.size };
});
```

```tsx
import { Form } from 'reknew';
import { uploadAvatarAction } from '../src/model/upload.server';

export function AvatarUploader() {
  return (
    <Form action={uploadAvatarAction} encType="multipart/form-data">
      <input type="file" name="avatar" />
      <button type="submit">Upload</button>
    </Form>
  );
}
```

### Pattern D: Type-Safe `useSearchParams` and `useParams`

```tsx
import { useParams, useSearchParams } from 'reknew';
import { z } from 'zod';

const filterSchema = z.object({
  q: z.string().default(''),
  page: z.coerce.number().default(1),
});

export default function CategoryPage() {
  const { slug } = useParams<'/categories/:slug'>();
  const [query, setQuery] = useSearchParams(filterSchema);

  return (
    <button type="button" onClick={() => setQuery({ page: query.page + 1 })}>
      {slug}: Page {query.page} (search: {query.q})
    </button>
  );
}
```

### Pattern E: API Route (`app/**/route.ts`) & Middleware (`app/middleware.ts`)

```ts
// app/api/posts/[id]/route.ts
import type { ApiRouteContext } from 'reknew/types';

export async function GET(_request: Request, { params, searchParams }: ApiRouteContext) {
  return Response.json({ id: params.id, tab: searchParams.get('tab') });
}
```

```ts
// app/middleware.ts
import type { MiddlewareContext } from 'reknew/types';

export const config = { matcher: ['/dashboard/:path*', '/api/:path*', '/_reknew/:path*'] };

export default async function middleware(
  request: Request,
  { next, rewrite, resolveSessionUser, setSessionUser, set, requestId }: MiddlewareContext,
) {
  if (new URL(request.url).pathname === '/promo') {
    return rewrite('/articles/special?src=promo');
  }
  const user = await resolveSessionUser();
  setSessionUser(user);
  set('startedAt', Date.now());

  const res = await next();
  const headers = new Headers(res.headers);
  headers.set('X-Request-Id', requestId);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
```

*Note:* Values set with `setSessionUser()` and `set()` propagate into downstream API routes, SSR private loaders, `private-batch`, and `serverAction` via `getRequestContext()`, while `scope: 'public'` loaders remain isolated. Inside API routes (`app/**/route.ts`), sessions are deferred lazily until `await getRequestContext()?.resolveSessionUserAsync?.()` is called. Calling `invalidate(tag)` inside API routes or middleware flushes both server caches and `PlatformAdapter.purgeCdnTags`. On the client, `useBlocker` intercepts `<Link>`, `navigate()`, browser Back/Forward (`popstate`), and `beforeunload` events while preserving `{ replace }` on `proceed()`.

### Pattern F: CLI & Deployment

```sh
reknew dev                   # Development server (Vite + SSR + RPC + terminal telemetry)
reknew build                 # Builds dist/client and dist/server/entry.js
reknew build --adapter vercel # Emits Vercel Build Output API v3 (.vercel/output; also auto-detected via VERCEL=1)
reknew start                 # Production Node.js 20+ server (reads PORT, HOST, REKNEW_SECRET, REKNEW_MODE)
```

Runtime mode (`stateful` vs `serverless`) is auto-detected; override with `REKNEW_MODE`. For distributed KV/Redis caching use `createKvCacheAdapter(backend)` from `'reknew/server'`, for Vercel runtime caching/CDN purging use `createVercelPlatformAdapter()` (auto-injected by `--adapter vercel`), and customize CSP/document attributes via `security.csp` / `ssr.document`. For custom servers, import `createNodeHandler` or `createEdgeHandler` from `'reknew/server'` and `import serverEntry from './dist/server/entry.js'`.

---

## 6. Self-Correction Guide (Diagnosing Runtime & Build Signals)

| Signal / Error | Root Cause & Fix |
| :--- | :--- |
| `PublicLoaderSecurityError` | A `scope: 'public'` loader accessed cookies, headers, session user, `locals`, response headers, a `private` loader, or sent `Authorization`/`Cookie` via `ctx.fetch()`. Change the loader to `scope: 'private'` or remove the private dependency. |
| `[waterfall: unhoisted]` in dev terminal | A loader's arguments could not be statically traced from route `params`/`searchParams`/props/hooks (max 3 hops). Pass route params cleanly, move dependent lookups inside a single `serverLoader`, or export `export const preload: RoutePreloadFunction` from `page.tsx`. |
| `[reknew] SSR shell for "..." suspended at the route boundary` | A mixed route read a `scope: 'private'` loader above any `<Suspense>` boundary. Move the private `.read()` into a child component wrapped in `<Suspense fallback={...}>`. |
| `Server-only module/package cannot be imported in client code` | A client component imported a pure `*.server.*` module (without `serverLoader`/`serverAction`), `node:*`, `reknew/server`, or `reknew/vite`. Move the import inside a `serverLoader` or `serverAction` body. |
| `Cannot modify response headers or cookies after SSR streaming headers have already been flushed` | `ctx.setCookie()` was called inside a streamed `SHELL` or unhoisted `<Suspense>` loader. Move cookie writes to a `serverAction`, `app/middleware.ts`, or a `DYNAMIC` hoisted loader. |

---

## 7. Verification Before Finishing Tasks

Run after code changes in a Reknew project:

```sh
pnpm typecheck
pnpm build
```
