# Routing, API Routes & Middleware

## File-Based Routing (`app/` Only)

`reknew` scans exclusively `<projectRoot>/app/` for route files. Everything under `src/` is ignored by the router.

| File | Purpose |
| :--- | :--- |
| `page.tsx` | Leaf route UI component |
| `layout.tsx` | Persistent nested layout shared across sibling routes |
| `loading.tsx` | Optional route-level `<Suspense>` fallback |
| `error.tsx` | Route error boundary (`{ error, reset }`) |
| `not-found.tsx` | Route or root 404 boundary |
| `route.ts` | Non-HTML Web Standards HTTP API route |
| `middleware.ts` | Server-only HTTP middleware (`app/middleware.ts`) |

### Dynamic Segments & Route Groups

- Dynamic segment: `app/posts/[postId]/page.tsx` → `/posts/:postId`
- Catch-all: `app/docs/[...slug]/page.tsx` → `/docs/*slug`
- Optional catch-all: `app/docs/[[...slug]]/page.tsx` → `/docs` and `/docs/*slug`
- Route groups (omitted from URL): `app/(marketing)/about/page.tsx` → `/about`

The Vite plugin automatically generates `.reknew/routes.d.ts`, giving strict autocomplete for `<Link to="...">` and typed `useParams<'/posts/:postId'>()`.

---

## `useParams` and `useSearchParams`

```tsx
import { useParams, useSearchParams } from 'reknew';
import { z } from 'zod';

const searchSchema = z.object({
  q: z.string().default(''),
  page: z.coerce.number().default(1),
});

export default function SearchPage() {
  const { category } = useParams<'/categories/:category'>();
  const [query, setQuery] = useSearchParams(searchSchema);

  return (
    <button onClick={() => setQuery({ page: query.page + 1 })}>
      Next Page in {category} (current: {query.page})
    </button>
  );
}
```

---

## Automatic Loader Hoisting & Optional `preload`

At build time, `reknew` statically traces `loader.read()` calls from `page.tsx` and `layout.tsx`—including through child component JSX props and custom hooks up to 3 levels deep—to hoist and parallelize loader execution before rendering.

In development, any loader that could not be statically hoisted is annotated with `[waterfall: unhoisted]` in the terminal telemetry log. For highly dynamic arguments that cannot be analyzed statically, export an optional `preload` function from `page.tsx`:

```ts
import type { RoutePreloadFunction } from 'reknew/types';
import { customLoader } from '../src/model/custom.server';

export const preload: RoutePreloadFunction = ({ params, searchParams }) => [
  { loader: customLoader, args: { key: `${params.id}:${searchParams.get('tab') ?? 'main'}` } },
];
```

---

## API Routes (`app/**/route.ts`)

Export any Web Standards HTTP method handler (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`):

```ts
// app/api/posts/[id]/route.ts
import type { ApiRouteContext } from 'reknew/types';

export async function GET(_request: Request, { params, searchParams }: ApiRouteContext) {
  return Response.json({
    id: params.id,
    includeComments: searchParams.get('comments') === '1',
  });
}

export async function DELETE(_request: Request, { params }: ApiRouteContext) {
  return new Response(null, { status: 204 });
}
```

- `HEAD` automatically falls back to `GET` with an empty body when `HEAD` is not exported.
- `OPTIONS` automatically returns `204 No Content` with the `Allow` header.
- Unsupported methods return `405 Method Not Allowed` with the `Allow` header.
- Defining both `page.tsx` and `route.ts` at the same URL path produces a compile-time error.
- Calling `invalidate(tag)` inside API route handlers (`app/**/route.ts`) or `app/middleware.ts` automatically flushes both server cache tags/keys and `PlatformAdapter.purgeCdnTags` after execution.
- Session lookups are evaluated lazily on API routes: unauthenticated endpoints like `GET /api/health` incur zero `getSessionUser` overhead, while authenticated handlers can resolve sessions on demand via `await getRequestContext()?.resolveSessionUserAsync?.()` (or read a value already populated by `app/middleware.ts` via `getSessionUser()`).

---

## Navigation Guards (`useBlocker`) & Scroll Restoration

`RouterRoot` configures `window.history.scrollRestoration = 'manual'` while mounted, automatically persists per-history-entry scroll coordinates in `sessionStorage`, and restores them across `popstate` back/forward transitions. To guard unsaved changes across `<Link>`, `navigate()`, browser back/forward (`popstate`), and `beforeunload` tab closes (while preserving `{ replace }` options when proceeding), use `useBlocker`:

```tsx
import { useBlocker } from 'reknew';

export function EditorForm({ isDirty }: { isDirty: boolean }) {
  const blocker = useBlocker(isDirty);

  if (blocker.state === 'blocked') {
    return (
      <div>
        <p>Discard unsaved changes to navigate to {blocker.nextLocation}?</p>
        <button type="button" onClick={blocker.proceed}>Leave</button>
        <button type="button" onClick={blocker.reset}>Stay</button>
      </div>
    );
  }
  return null;
}
```

---

## Request Middleware (`app/middleware.ts`)

Create `app/middleware.ts` to intercept requests before SSR, API routes, and RPC endpoints. Because middleware runs in the same Web Standards runtime as your loaders, it can directly populate `RequestContext` without smuggling strings through headers:

```ts
// app/middleware.ts
import type { MiddlewareContext } from 'reknew/types';

export const config = {
  matcher: ['/dashboard/:path*', '/api/:path*'],
};

export default async function middleware(
  request: Request,
  { next, rewrite, resolveSessionUser, setSessionUser, set, requestId }: MiddlewareContext,
) {
  const pathname = new URL(request.url).pathname;
  if (pathname === '/promo') {
    return rewrite('/articles/special?src=promo');
  }

  if (pathname.startsWith('/dashboard')) {
    const user = await resolveSessionUser();
    if (!user) {
      return Response.redirect(new URL('/login', request.url), 302);
    }
    setSessionUser(user);
  }

  set('startedAt', Date.now());

  const response = await next();
  const headers = new Headers(response.headers);
  headers.set('X-Request-Id', requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
```

Routes excluded from `config.matcher` bypass middleware completely, preserving zero-overhead `STATIC` cache hits. Use `resolveSessionUser()` instead of resolving sessions eagerly so routes that do not read authentication never trigger unnecessary database or session lookups, and use `rewrite(target)` to dispatch internally without sending a `302` redirect.
