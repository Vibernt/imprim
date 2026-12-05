# Migrating to `imprim-worker`

This guide covers moving an existing Cloudflare Worker app from custom auth/session/back-channel/MCP/workspace glue built on `imprim-client` to `imprim-worker` (`0.2.0`), without changing your Imprim client registration, issuer, user `sub` values, or `imprim-client` version (`0.13.0`+).

## 1. Vendor the pinned bundles

Build both single-file bundles (and sibling TypeScript declarations) from Imprim and copy them into your repo:

```bash
node scripts/build-client.mjs   # dist/imprim-client.mjs
node scripts/build-worker.mjs   # dist/imprim-worker.mjs + dist/imprim-worker.d.mts
```

Keep both SHA-256 header lines intact (`// imprim-worker 0.2.0 body-sha256 <digest>`) and pin them in your CI check if you already verify `imprim-client`. `dist/imprim-worker.d.mts` imports `./imprim-client.mjs` directly, so no path rewriting is required.

## 2. Provision storage tables (D1 or SQLite DO)

- **D1:** Add a migration containing `D1_SCHEMA_SQL` (or `buildSchemaSql('<prefix>_')` if you want a custom table prefix). All tables use `imprim_*` names by default so they do not collide with existing app tables (`sessions`, `tenants`, `users`, etc.).
- **SQLite Durable Object:** Pass `ctx.storage` to `createDurableObjectStorage(ctx.storage)`. Tables are created idempotently with `CREATE TABLE IF NOT EXISTS`.
- **Existing schema:** If you must keep your existing table layout during a phased rollout, implement the `WorkerAuthStorage` interface (`packages/imprim-worker/index.d.ts`) over your existing queries and swap to `createD1Storage` / `createDurableObjectStorage` later.

## 3. Replace OIDC login, callback, and logout routes

| Custom code to remove | Replacement in `imprim-worker` |
|---|---|
| `next` / `returnTo` sanitizer + login transaction cookie + D1/DO single-use table | `auth.handleLogin(request)` + `auth.handleCallback(request)` |
| `email_verified` & `sub` validation + `retry=other` (`prompt=login`) | Built into `handleLogin` / `handleCallback` |
| `onUser` local principal upsert & invitation/admission check | Pass `onUser({ sub, email, name, invite, claims, workspaces })` to `createWorkerAuth` |
| `POST /auth/logout` CSRF check + `id_token_hint` lookup + cookie clearing | `auth.handleLogout(request)` (set `storeIdToken: true` + `sealingSecret` if you need `id_token_hint` or shared-workspace `actorToken`) |

**Cookie migration note:** `imprim-worker` defaults to `__Host-<cookiePrefix>_session` and `__Host-<cookiePrefix>_csrf` on HTTPS (7-day TTL, `HttpOnly` session, `SameSite=Lax`) and rejects duplicate auth cookie headers (`400 duplicate_cookie`). Pass `cookiePrefix`, `hostPrefix: false`, or explicit `cookieNames: { session, csrf, login }` plus `csrfHeader` to match existing frontend cookies/headers without post-processing wrappers. Zero-PII apps that do not request the `email` scope can pass `requireEmail: false`. SPA callers that `fetch('/auth/logout', { method: 'POST', headers: { accept: 'application/json', ... } })` automatically receive `200 { ok: true, logoutUrl }` with clearing `Set-Cookie` headers.

## 4. Replace session + CSRF middleware

Replace hand-rolled cookie parsing, SHA-256 session lookup, `Origin` checks, and constant-time CSRF verification with:

```js
const session = await auth.requireSession(request); // safe methods: cookie; mutations: cookie + Origin + CSRF
```

- For optional auth routes, use `await auth.authenticateSession(request)` (returns `null` when signed out).
- To retrieve a sealed `id_token` for Imprim workspace actor calls (`client.createWorkspace({ actorToken })`, etc.), call `await auth.unsealSessionIdToken(session)`.

## 5. Replace `/auth/imprim/backchannel`

Replace custom form size limits, `verifyBackchannel` switch statements, replay tables, logout fences, and grant denial writes with:

```js
return auth.handleBackchannel(request, ctx);
```

- Wire app-specific side effects through `backchannel.onLogout`, `backchannel.onRevocation`, `backchannel.onUserEvent` (or `backchannel.onProfileRefresh`), and `backchannel.onWorkspaceEvent`.
- If you previously verified `revocation_token` resources against a strict URL pattern, move that check into `backchannel.validateResource`.
- Verify your Imprim client's `backchannel_uri` matches `routes.backchannel` (default `/auth/imprim/backchannel`, configurable via `routes: { backchannel: '/auth/backchannel' }`).

## 6. Replace MCP protected-resource metadata and bearer/DPoP checks

Replace custom `/.well-known/oauth-protected-resource/...` handlers, `Authorization` parsing, `verifyAccessToken` calls, DPoP replay tables, and `role ∩ scope` filters with:

- Metadata: `auth.handleProtectedResourceMetadata(request)` (automatically routed by `auth.handleRequest`; pass `mcp: { cors: true, cacheControl: 'no-store', headers: { ... } }` if browser/MCP clients require CORS or custom caching).
- Verification: `await auth.authenticateMcp(request, { requiredScopes })` and `auth.mcpErrorResponse(error)`.
- Configure `mcp.roleScopes`, `mcp.resolveResource`, and (if not using synced workspace storage directly) `mcp.resolveRole`.

## 7. Replace shared-workspace membership sync

Configure `workspaces: { product: '<your-product-slug>', allowedKinds: ['team', 'personal'] }` on `createWorkerAuth`:

- Sign-in automatically reconciles memberships (`syncOnLogin: true` by default), including lost removal events.
- Back-channel workspace events (`workspace-member-*`, `workspace-role-changed`, `workspace-updated`, `workspace-products-changed`, `workspace-closed`) automatically trigger full-snapshot syncs on any version advance (including version gaps like `v1 -> v5`).
- In your Worker `scheduled()` handler, call `await auth.sweepWorkspaces()` and `await auth.pruneExpired()`.

## 8. Verify before cutting over

1. Run your app's test suite with `createMemoryStorage()` and your real D1/DO binding.
2. Verify sign-in, CSRF-protected mutation, sign-out, back-channel logout, MCP bearer/DPoP token verification, and workspace event sync against staging.
3. Confirm old custom auth tables are drained before dropping them in a follow-up migration.
