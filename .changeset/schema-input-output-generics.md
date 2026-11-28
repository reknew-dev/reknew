---
"reknew": patch
---

Support separate input and output generics in `Schema<TOutput, TInput>`, `serverLoader`, and `serverAction` so schemas with defaults (such as Zod `.default()`) accept optional client arguments without type assertions.
