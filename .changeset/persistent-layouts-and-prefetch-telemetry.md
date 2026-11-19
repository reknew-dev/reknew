---
'reknew': patch
---

Preserve shared persistent layouts across CSR route transitions by placing `RouteErrorBoundary` inside the layout wrapper, support multi-level nested `layout.tsx` composition across SSR and client virtual routes, exclude shared persistent layout chunks from Prefetch/CSR telemetry, deduplicate hoisted route loaders by argument signature, and label `<Link>` prefetch telemetry events with `viewport` and `intent` triggers.
