---
'reknew': patch
---

Preserve JSX component tags and TypeScript runtime value expressions during client AST dead-code elimination, exclude shadowed local bindings, support `ClassDeclaration` and per-declarator `VariableDeclaration` cleanup, rewrite `reknew/server` loader/action imports to `reknew`, support aliased imports in SSR mode, parse generic arrows in `.ts` files, and handle multiline import specifier removal cleanly.
