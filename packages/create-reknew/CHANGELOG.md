# create-reknew

## 0.3.0

No changes in this release.

## 0.2.0

### Patch Changes

- 4be70c7: Scaffold a lightweight `AGENTS.md` in new Reknew apps pointing AI coding agents to bundled documentation in `node_modules/reknew/` and update `app/page.tsx` to use zero-arg `greetingLoader.read()`.

## 0.1.0

### Minor Changes

- 9da111e: Introduce the zero-dependency `create-reknew` scaffolding CLI package (`pnpm create reknew`), providing single-prompt project setup and a minimal single-template Reknew starter (`app/layout.tsx`, `app/page.tsx`, `app/not-found.tsx`, `app/error.tsx`, `app/api/health/route.ts`).

### Patch Changes

- b75b7ed: Isolate `symbolicBindings` and `destructuredParams` per function scope during route module AST hoisting analysis, handle non-`Error` values safely in `create-reknew`'s scaffolded `app/error.tsx`, and bundle `LICENSE` with `create-reknew`.
