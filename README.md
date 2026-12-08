# reknew

> **Render what's new, reuse what you knew.**

`reknew` is a React 19 and Vite meta-framework built around declarative server data separation, automatic shell streaming, and ETag cache negotiation.

Write standard React 19 components without `'use client'` or `'use server'` directives. Declare your data boundaries once with `serverLoader` and `serverAction`—`reknew` automatically strips server code from client bundles, caches full pages or static shells on the server, streams personalized data in the same HTTP response, and reuses client cache across instant soft navigations.

---

## Key Features

- **Declarative Server Separation (`serverLoader`, `serverAction`):** Server-only imports, database drivers, and secrets are stripped at build time and replaced with lightweight client proxies. Non-RPC value exports from `*.server.*` files are stripped as well, and client imports of pure server files, non-RPC exports, Node built-ins, or configured server packages fail fast at compile time.
- **Zero-Directive Automatic SSR Modes (`STATIC` / `SHELL` / `DYNAMIC`):**
  - **`STATIC`**: Pure `public` routes cache full rendered HTML with per-request CSP nonce substitution and CDN `s-maxage` / `Cache-Tag` / `ETag` headers.
  - **`SHELL`**: Mixed `public` + `private` routes serve the cached public HTML shell immediately (`0ms` TTFB) and stream per-user `private` loader payloads via `window.__REKNEW_PUSH__` in the same HTTP response—no special cache directives required, just standard React `<Suspense>`.
  - **`DYNAMIC`**: Pure `private` routes stream fresh personalized HTML per request.
- **Unified Client `DataCache` & Network Efficiency:**
  - Monotonic browser clock (`performance.now()`) TTL tracking immune to system clock skew.
  - RFC 9110 Weak ETag (`W/"<xxHash64>"`) negotiation with `304 Not Modified` touch.
  - Automatic `private` loader batching (`POST /_reknew/private-batch`) and Single-Flight mutations (`POST /_reknew/action/:id`) with key-scoped optimistic overlays.
  - Short-lived HMAC-signed revision tokens (`rev`) to bypass async CDN purge lag right after mutations.
- **Clean `app/` Routing, Freedom in `src/`:** File-based routing scans only `<projectRoot>/app/` (`page.tsx`, `layout.tsx`, `loading.tsx`, `error.tsx`, `not-found.tsx`, `route.ts`, `middleware.ts`), leaving `src/` completely free for any folder architecture.
- **Web Standards First:** Built on `Request`, `Response`, `Headers`, and `ReadableStream` for zero-friction deployment on Node.js 20+, Docker, Cloudflare Workers, Vercel, Bun, and Deno.

---

## Quick Start

Requirements: **Node.js 20+** and **React 19.2+**.

```sh
pnpm create reknew my-app
cd my-app
pnpm install
pnpm dev
```

Build and run in production:

```sh
pnpm build
pnpm start
```

---

## At a Glance

```ts
// src/entities/article/article.server.ts
import { createTag, invalidate, serverAction, serverLoader } from 'reknew';
import { z } from 'zod';
import { db } from '../lib/db.server';

export const ArticleTag = createTag((postId: string) => `article:${postId}`);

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
  },
);

export const likeArticleAction = serverAction(
  async ({ postId }) => {
    await db.post.incrementLikes(postId);
    invalidate(ArticleTag(postId));
    return { ok: true };
  },
  { schema: z.object({ postId: z.string() }) },
);
```

```tsx
// app/posts/[postId]/page.tsx
import { createHead, useAction } from 'reknew';
import { articleLoader, likeArticleAction } from '../../../src/entities/article/article.server';

export const head = createHead(
  articleLoader,
  ({ params }) => ({ postId: params.postId }),
  ({ data }) => ({ title: `${data.title} | Blog` }),
);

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
      <h1>{article.title}</h1>
      <button disabled={isPending} onClick={() => onLike({ postId: params.postId })}>
        Like ({article.likeCount})
      </button>
    </article>
  );
}
```

---

## Package Exports

`reknew` is published as a single Pure ESM package with four subpath exports:

| Import Path | Purpose |
| :--- | :--- |
| `reknew` | Client & shared runtime (`serverLoader`, `serverAction`, `useAction`, `useCache`, `useHydrated`, `useRouter`, `useParams`, `useSearchParams`, `useBlocker`, `createHead`, `mergeHeadMetadata`, `createTag`, `invalidate`, `redirect`, `notFound`, `<Link>`, `<Image>`, `<Form>`) |
| `reknew/server` | Server runtime & adapters (`createNodeHandler`, `createEdgeHandler`, `createRequestHandler`, `createVercelPlatformAdapter`, `createKvCacheAdapter`, `emitVercelBuildOutput`, `buildCspHeader`, `handleSsr`, `handleRpcRequest`, `handleApiRoute`, `handleImageRequest`, `createServerMemoryCache`, `getRequestContext`) |
| `reknew/vite` | Vite plugin (`reknew()`) and compiler utilities |
| `reknew/types` | Pure TypeScript type definitions (`ReknewConfig`, `Schema`, `CacheClient`, `ServerCacheStoreAdapter`, etc.) |

---

## Documentation

- [Getting Started](./docs/getting-started.md)
- [Core Concepts](./docs/core-concepts.md)
- [Routing, API Routes & Middleware](./docs/routing-and-api.md)
- [Caching & Security](./docs/caching-and-security.md)
- [Deployment](./docs/deployment.md)

## AI Coding Agents

`reknew` ships version-matched AI documentation and an [Agent Skills](https://agentskills.io) definition directly inside the package:

- **Bundled local docs:** `node_modules/reknew/skills/reknew/SKILL.md` and `node_modules/reknew/docs/llms-full.txt`
- **LLM index:** [`llms.txt`](./llms.txt)
- **Agent Skill:** [`skills/reknew/SKILL.md`](./skills/reknew/SKILL.md) (installable via `npx skills add reknew-dev/reknew`)
- Projects created with `pnpm create reknew` automatically include a lightweight `AGENTS.md` pointing coding agents to the bundled docs.

---

## Benchmarks & Development

Run the built-in throughput and multi-route bandwidth benchmark suite locally:

```sh
pnpm install
pnpm build
pnpm test
pnpm test:e2e
pnpm bench
```

## License

[MIT](./LICENSE)
