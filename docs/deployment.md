# Deployment

`reknew` automatically detects your deployment environment and adjusts caching behavior accordingly:

- **`stateful`** (Node.js, Docker, VMs): Enables the built-in byte-bounded LRU `ServerMemoryCache` with stampede coalescing (`inFlightMap`).
- **`serverless`** (Vercel, AWS Lambda, Netlify, Cloudflare Workers, Deno Deploy): Disables local in-memory caching by default to prevent stale reads across ephemeral instances, delegating caching to CDN headers (`s-maxage`, `Cache-Tag`) or an external `ServerCacheStoreAdapter`.

Override auto-detection at any time with `REKNEW_MODE=stateful` or `REKNEW_MODE=serverless`.

---

## 1. Node.js 20+ & Docker (`reknew build && reknew start`)

Build and start directly with the built-in CLI:

```sh
pnpm build
REKNEW_SECRET="replace-with-a-32-char-random-secret" PORT=3000 pnpm start
```

### Example `Dockerfile`

```dockerfile
FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
EXPOSE 3000
CMD ["npx", "reknew", "start"]
```

### Custom Node.js HTTP Server

If you need to mount Reknew inside an existing Node.js server:

```ts
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createNodeHandler } from 'reknew/server';
import serverEntry from './dist/server/entry.js';

const viteManifest = JSON.parse(
  readFileSync('./dist/client/.vite/manifest.json', 'utf8'),
);

const handler = createNodeHandler({
  manifest: serverEntry.manifest,
  loaders: serverEntry.getLoaders(),
  actions: serverEntry.getActions(),
  viteManifest,
  clientDistDir: './dist/client',
  trustProxy: true,
  secrets: [process.env.REKNEW_SECRET!],
});

createServer((req, res) => {
  void handler(req, res);
}).listen(3000);
```

### Static Asset Caching & Compression (`createNodeHandler`)

`createNodeHandler` serves `clientDistDir` automatically with:
- Weak `ETag` (`W/"<size>-<mtime>"`) negotiation returning `304 Not Modified` on `If-None-Match`.
- Immutable caching for `/assets/*` (`public, max-age=31536000, immutable`), PWA-safe `no-cache, must-revalidate` for `/sw.js`, and `.webmanifest` / `.xml` MIME support.
- Streaming Brotli (`br`) and Gzip (`gzip`) compression on compressible assets `>= 1024` bytes.

---

## 2. Vercel Zero-Config Deployment (Build Output API v3)

`reknew build` automatically emits a Vercel Build Output API v3 bundle (`.vercel/output`) when `VERCEL=1` is set in the environment or when `--adapter vercel` is passed:

```sh
reknew build --adapter vercel
```

This generates:
- `.vercel/output/static/`: Client assets (excluding `.vite` metadata).
- `.vercel/output/functions/__reknew.func/`: Serverless Node.js handler (`index.mjs` with `createVercelPlatformAdapter()` enabled by default, `@vercel/nft`-traced `node_modules`, and `.vc-config.json` with `supportsResponseStreaming: true`).
- `.vercel/output/config.json`: Build Output v3 routes for `/assets/*`, `/sw.js`, filesystem assets, and catch-all SSR fallback.

Customize function options in `reknew.config.ts`:

```ts
import type { ReknewConfig } from 'reknew/types';

export default {
  mode: 'serverless',
  vercel: {
    runtime: 'nodejs22.x',
    regions: ['iad1'],
    maxDuration: 30,
    memory: 1024,
    nativeCache: true,
  },
  security: { secrets: [process.env.REKNEW_SECRET!] },
} satisfies ReknewConfig;
```

For `nativeCache: true` (default) on Vercel, install optional `@vercel/functions` so `createVercelPlatformAdapter()` connects `Vercel Runtime Cache`, `Vercel-CDN-Cache-Control`, `Vercel-Cache-Tag`, `invalidateByTag`, and `waitUntil` automatically.

### Built-in Vercel Git Integration (Zero CI YAML)

For most teams, you do not need any custom GitHub Actions workflow:

1. Connect your Git repository in Vercel, select **Framework Preset: Other**, and leave **Output Directory** empty (Vercel automatically reads `.vercel/output` when present).
2. Add `.vercel` to your `.gitignore`.
3. Push to Git: Vercel automatically sets `VERCEL=1`, runs `reknew build`, emits `.vercel/output` (v3), and deploys Preview and Production branches with zero CI YAML.

> **Note on static images:** Because `.vercel/output/static` is served directly by Vercel's Edge CDN outside the serverless `__reknew.func` filesystem bundle, configure an external image CDN via `configureImages({ loader })` in shared code or reference static images directly from `public/` rather than relying on local `/_reknew/image` disk lookups.

### Vercel CI/CD Example (`.github/workflows/deploy-vercel.yml`)

```yaml
name: Deploy to Vercel
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm reknew build --adapter vercel
      - run: npx vercel deploy --prebuilt --prod --token=${{ secrets.VERCEL_TOKEN }}
```

---

## 3. Edge Runtimes & `PlatformAdapter` (Cloudflare Workers, Bun, Deno)

Use `createEdgeHandler` from `reknew/server` (pure Web Standards `fetch(request)` export):

```ts
import { createEdgeHandler } from 'reknew/server';
import viteManifest from './dist/client/.vite/manifest.json' with { type: 'json' };
import serverEntry from './dist/server/entry.js';

export default createEdgeHandler({
  manifest: serverEntry.manifest,
  loaders: serverEntry.getLoaders(),
  actions: serverEntry.getActions(),
  viteManifest,
  mode: 'serverless',
  secrets: [process.env.REKNEW_SECRET!],
});
```

> **Note for Cloudflare Workers:** Enable the `nodejs_compat` compatibility flag in `wrangler.toml` so `node:async_hooks` (`AsyncLocalStorage`) is available.

---

## 4. Distributed KV & Platform Caching (`createKvCacheAdapter` / `ServerCacheStoreAdapter`)

In multi-instance or serverless deployments, connect Redis, Upstash, or Cloudflare KV in O(1) without scanning keys using `createKvCacheAdapter` from `reknew/server` (or pass a custom `ServerCacheStoreAdapter` / `PlatformAdapter`):

```ts
import { createKvCacheAdapter } from 'reknew/server';
import type { KvCacheBackend, ReknewConfig } from 'reknew/types';

const redisBackend: KvCacheBackend = {
  get: async (key) => null,
  set: async (key, value, ttlSeconds) => {},
  del: async (key) => {},
  incr: async (key) => 1,
  mget: async (keys) => keys.map(() => null),
};

export default {
  mode: 'serverless',
  cache: {
    storeAdapter: createKvCacheAdapter(redisBackend, { keyPrefix: 'myapp:' }),
  },
  security: { secrets: [process.env.REKNEW_SECRET!] },
} satisfies ReknewConfig;
```

When deploying to another platform, provide `platform?: PlatformAdapter` (`cacheStore`, `formatCdnHeaders`, `purgeCdnTags`, `waitUntil`) to integrate native CDN cache headers and on-demand tag purging automatically across `STATIC` SSR, `public` loaders, API routes, middleware, and `serverAction`.

> **Redis Eviction Policy Tip:** When backing `createKvCacheAdapter` with Redis, configure `maxmemory-policy volatile-lru` (never `allkeys-lru`). Cached data entries carry a `ttlSeconds` expiration, whereas O(1) tag-version (`*:tv:*`) and prefix-version (`*:pv:*`) counter keys are stored without a TTL so version counters are never evicted prematurely under memory pressure.

---

## 5. Built-In Image Optimization (`/_reknew/image`)

- **Node.js (`stateful` & Node `serverless`):** Install optional `sharp` (`pnpm add sharp`) to enable automatic AVIF/WebP conversion and resizing at `/_reknew/image`.
- **Remote Images:** Allowlist trusted hosts via `images.remoteDomains` to prevent SSRF.
- **Edge Runtimes / External CDNs:** Without `sharp`, `/_reknew/image` safely falls back to original image bytes (with `image/*` MIME validation and sandbox CSP), or configure a custom `loader` via `configureImages({ loader })` in a shared module executed on both server and client (for example, at the top of `app/layout.tsx`, since function loaders in `reknew.config.ts` are not serialized to client bundles).
