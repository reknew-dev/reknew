# reknew

> **Render what's new, reuse what you knew.**

`reknew` is a React 19 + Vite meta-framework with declarative server data separation, automatic `STATIC` / `SHELL` / `DYNAMIC` streaming SSR, and ETag cache negotiation.

## Installation

```sh
pnpm create reknew my-app
```

Or add to an existing React 19 + Vite project:

```sh
pnpm add reknew react@^19.2.0 react-dom@^19.2.0
pnpm add -D vite
```

Configure `vite.config.ts`:

```ts
import reknew from 'reknew/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [reknew()],
});
```

## CLI Commands

```sh
reknew dev    # Start Vite development server with SSR, RPC, and terminal telemetry
reknew build  # Build client/SSR bundles (auto-emits .vercel/output when VERCEL=1 or --adapter vercel)
reknew start  # Start production Node.js server using built dist/ outputs
```

## Subpath Exports

- `reknew`: React 19 runtime hooks, `<Link>`, `<Image>`, `<Form>`, `useBlocker`, `createHead`, `mergeHeadMetadata`, `serverLoader`, `serverAction`, `createTag`, `invalidate`, `redirect`, `notFound`
- `reknew/server`: Web Standards SSR/RPC/API/Image handlers, `createNodeHandler`, `createEdgeHandler`, `createRequestHandler`, `createVercelPlatformAdapter`, `createKvCacheAdapter`, `emitVercelBuildOutput`, `buildCspHeader`, `createServerMemoryCache`
- `reknew/vite`: Vite compiler plugin (`reknew()`)
- `reknew/types`: TypeScript interfaces and types

## Documentation

Full guides and examples are available in the [GitHub repository](https://github.com/reknew-dev/reknew).

## License

MIT
