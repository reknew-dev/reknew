---
"reknew": patch
---

Fix `MagicString` edit conflicts and server code leakage when dead-code elimination removes sibling declarators in multi-declarator `serverLoader` / `serverAction` statements, and avoid injecting unused proxy imports when unexported calls are eliminated.
