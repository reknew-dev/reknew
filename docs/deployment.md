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

---

## 2. Edge Runtimes (Cloudflare Workers, Bun, Deno)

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

## 3. External Shared Cache (`ServerCacheStoreAdapter`)

In multi-instance or serverless deployments, plug in Redis, Upstash, or Cloudflare KV by implementing `ServerCacheStoreAdapter` in `reknew.config.ts`:

```ts
import type { ReknewConfig, ServerCacheStoreAdapter } from 'reknew/types';

const redisAdapter: ServerCacheStoreAdapter = {
  async get(key) {
    return null;
  },
  async set(key, entry) {},
  async delete(key) {},
  async deleteByPrefix(prefix) {},
  async invalidateTags(tags) {},
};

export default {
  mode: 'serverless',
  cache: { storeAdapter: redisAdapter },
  security: { secrets: [process.env.REKNEW_SECRET!] },
} satisfies ReknewConfig;
```

---

## 4. Built-In Image Optimization (`/_reknew/image`)

- **Node.js (`stateful` & Node `serverless`):** Install optional `sharp` (`pnpm add sharp`) to enable automatic AVIF/WebP conversion and resizing at `/_reknew/image`.
- **Remote Images:** Allowlist trusted hosts via `images.remoteDomains` to prevent SSRF.
- **Edge Runtimes / External CDNs:** Without `sharp`, `/_reknew/image` safely falls back to original image bytes (with `image/*` MIME validation and sandbox CSP), or configure a custom `loader` via `configureImages({ loader })` in a shared module executed on both server and client (for example, at the top of `app/layout.tsx`, since function loaders in `reknew.config.ts` are not serialized to client bundles).
