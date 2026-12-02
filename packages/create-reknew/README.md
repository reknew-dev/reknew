# create-reknew

Scaffold a new [Reknew](https://github.com/reknew-dev/reknew) application with zero configuration.

## Usage

```sh
pnpm create reknew my-app
# or
npm create reknew@latest my-app
```

Then start the development server:

```sh
cd my-app
pnpm install
pnpm dev
```

## What's Included

- React 19 + Vite 8 + TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`)
- Minimal `app/` route structure (`layout.tsx`, `page.tsx`, `not-found.tsx`, `error.tsx`, `api/health/route.ts`)
- Preconfigured `reknew dev`, `reknew build`, and `reknew start` scripts

## License

MIT
