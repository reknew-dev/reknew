# Getting Started

`reknew` requires **Node.js 20 or later** and **React 19.2+**.

## Create a New Project

```sh
pnpm create reknew my-app
cd my-app
pnpm install
pnpm dev
```

Open `http://localhost:5173` to see your app running with streaming SSR, hot reload, and terminal debug telemetry.

## Project Structure

```text
my-app/
├── app/                      # File-based router (exclusively scanned by Reknew)
│   ├── api/
│   │   └── health/
│   │       └── route.ts      # Web Standards HTTP API route
│   ├── layout.tsx            # Root layout shared across routes
│   ├── page.tsx              # Home route ("/")
│   ├── not-found.tsx         # 404 Not Found boundary
│   └── error.tsx             # Error boundary with reset()
├── src/                      # Optional free-form directory (never scanned as routes)
├── vite.config.ts            # plugins: [reknew()]
├── tsconfig.json
└── package.json
```

Only the root `app/` directory is scanned for routes. You can organize your components, domain models, and utilities inside `src/` however you prefer—without colliding with route conventions.

## CLI Scripts

Your scaffolded `package.json` includes three commands:

| Command | Description |
| :--- | :--- |
| `reknew dev` | Starts the Vite development server with SSR, RPC, API routes, middleware, and terminal telemetry. Supports `--port` and `--host`. |
| `reknew build` | Builds the client bundle (`dist/client` + `.vite/manifest.json`) and production SSR server bundle (`dist/server/entry.js`). Supports `--adapter vercel` and auto-detects `VERCEL=1`. |
| `reknew start` | Starts the Node.js 20+ production server serving static assets, SSR, RPC, API routes, and middleware. Reads `PORT` and `HOST` environment variables. |

## Configuration

Most projects only need `vite.config.ts`:

```ts
import reknew from 'reknew/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [reknew()],
});
```

Set `REKNEW_SECRET` in production for HMAC-signed `userScope` derivation and revision tokens (`rev`). Runtime deployment mode (`stateful` vs `serverless`) is detected automatically and can be overridden with `REKNEW_MODE`.

For authentication, prefer populating the session in `app/middleware.ts` via `setSessionUser(user)` or deferring resolution on demand via `await resolveSessionUser()`. When you need custom runtime objects such as a `PlatformAdapter`, an external Redis/KV `storeAdapter` via `createKvCacheAdapter`, `security.csp` / `ssr.document` shell customization, or `server.trustProxy` / `server.getSessionUser` hooks for `reknew start`, create an optional `reknew.config.ts` at the project root.
