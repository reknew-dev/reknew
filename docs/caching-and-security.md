# Caching & Security

## 1. Automatic SSR Modes (`STATIC` / `SHELL` / `DYNAMIC`)

`reknew` selects the optimal SSR strategy automatically from the `scope` of loaders on each route:

| Mode | Condition | Behavior |
| :--- | :--- | :--- |
| **`STATIC`** | All loaders are `scope: 'public'` (or route has no loaders) | Caches full HTML under `shell:<path>` with per-request CSP nonce substitution, `ETag`, `Cache-Control: public, max-age=0, s-maxage=..., stale-while-revalidate=...` (configurable via `ssr.staleWhileRevalidateMs` / `serverSwrTime`), and `Cache-Tag` (plus `PlatformAdapter.formatCdnHeaders`). |
| **`SHELL`** | Route combines `scope: 'public'` loaders and `<Suspense>`-wrapped `scope: 'private'` loaders | Serves the cached public HTML shell immediately (`X-Reknew-Shell: 1`) and streams per-user private data via `window.__REKNEW_PUSH__` in the same HTTP response. |
| **`DYNAMIC`** | Pure `scope: 'private'` route (or `shellCache: 'off'` / route-boundary suspension fallback) | Streams fresh personalized HTML per request with `Cache-Control: private, no-store, no-cache, no-transform`. |

Configure SSR shell caching globally with `ssr.shellCache`:
- `'all'` *(default)*: Enables `STATIC`, `SHELL`, and per-loader SSR caching.
- `'static-only'`: Keeps `STATIC` and per-loader caching enabled; mixed routes render as `DYNAMIC`.
- `'off'`: Disables SSR shell and per-loader caching.

---

## 2. Client `DataCache`, Monotonic TTL & Weak ETag `304`

- **Clock-Skew Immunity:** Entry expiration (`staleAt`) is computed strictly with `performance.now() + effectiveTtl`. For `public` loaders, `effectiveTtl = Math.min(staleTime, serverRemainingTtlMs)`.
- **Weak ETag `304` Touch:** When `staleTime` expires, `reknew` sends `If-None-Match` (for `public` GET) or per-item `etag` (for `private-batch` POST). On `304 Not Modified`, `DataCache` extends `staleAt` without re-parsing payloads or re-rendering unchanged components.
- **Active Pinning + Inactive LRU:** Entries with mounted subscribers (`subscribers.size > 0`) are never evicted. Unsubscribed entries expire after `gcTime` (default 5 minutes) and are bounded by an LRU cap of 50 inactive entries.

---

## 3. Signed Revision Tokens (`rev`)

After a `serverAction` invalidates tags, async CDN purges may take 1–2 seconds to propagate globally. When `security.secrets` (or `REKNEW_SECRET`) is configured, `handleAction` issues a 15-second HMAC-SHA256 signed `rev` token bound to the invalidated tags and `userScope`.

Subsequent `public` loader requests matching those tags attach `&rev=<token>` to bypass stale CDN caches and refresh origin state. Expired or invalid tokens fall back gracefully to the normal cache path without returning an error.

---

## 4. Security Boundaries

- **Compile-Time Client Boundary Guard & `.server.*` Non-RPC Stripping:** Importing `*.server.*` (unless only consuming `serverLoader`/`serverAction` RPC exports), non-RPC exports from mixed `*.server.*` files, Node.js built-ins (`node:fs`, `node:crypto`, etc.), `reknew/server`, `reknew/vite`, `virtual:reknew/server-manifest`, or packages listed in `security.serverOnlyPackages` into client code fails the build immediately. All non-RPC exports in `*.server.*` files are automatically stripped from client bundles.
- **Runtime `PublicLoaderSecurityError`:** Inside a `scope: 'public'` loader, calling `ctx.getCookies()`, `ctx.getHeaders()`, `ctx.getSessionUser()`, `ctx.setCookie()`, `ctx.setResponseHeader()`, calling a `scope: 'private'` loader, or sending sensitive credentials (`Authorization`, `Cookie`, `X-Api-Key`, etc.) via `ctx.fetch()` throws `PublicLoaderSecurityError` to prevent private data leakage into shared caches.
- **Per-Request CSP Nonces, Declarative `security.csp`, `ssr.document` & XSS Escaping:** Every SSR response generates a cryptographic 16-byte nonce applied to `Content-Security-Policy` and all inline `<script>` tags. Customize CSP directives declaratively via `security.csp` (`buildCspHeader`, preserving default nonces while adding `imgSrc`, `connectSrc`, etc.) and sanitize `<html>` / `<body>` attributes via `ssr.document`. Route-boundary render errors automatically return HTTP `500` with `Cache-Control: no-store` and skip static shell caching. All serialized JSON passes through `safeJsonSerialize` to escape `<`, `>`, `&`, `\u2028`, and `\u2029`.
- **Multi-Tab Auth Isolation (`userScope`):** When `userScope` changes (e.g., login or logout), all `private` entries are purged immediately and synchronized across open tabs via `BroadcastChannel('__reknew_auth__')` (with `localStorage` fallback).
- **CSRF, Body Limits, Query Guards & Version Skew:** All `POST` RPC endpoints verify `Origin`/`Host` and `X-Reknew-Request: 1`, enforce incremental streaming body byte limits (`64KB` for `private-batch`, configurable `maxBodyBytes` default `1MB` for actions) and `public` loader `?args=` limits (`security.maxPublicLoaderArgsLength`, default `1024` bytes returning `414`), and return `X-Reload-Required: true` on `buildId` mismatch so the next navigation performs a clean hard reload.
