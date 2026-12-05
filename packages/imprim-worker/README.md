# imprim-worker

Zero-dependency Cloudflare Worker adapter on top of `imprim-client` (`0.13.0`+).

Standardizes the Worker glue that relying-party applications otherwise re-implement:
1. **OIDC Authorization Code + PKCE** login, callback, and CSRF-protected logout handlers (strict verified-email and `sub` keying, single-use login transactions, same-origin return-path validation).
2. **HttpOnly 7-day session + CSRF cookie middleware** (`__Host-` cookies on HTTPS, Origin + `Sec-Fetch-Site` + double-submit + SHA-256 hash checks, optional AES-256-GCM sealed `id_token` storage) with pluggable storage adapters for **Cloudflare D1**, **SQLite Durable Objects**, and **in-memory** testing.
3. **Back-channel webhook handler** (`/auth/imprim/backchannel`) covering `logout_token`, `revocation_token`, `user` lifecycle events (with `waitUntil` profile refresh), and `workspace` events with atomic `jti` replay protection and `204` / `400` / `405` / `413` / `415` / `503` semantics.
4. **Protected-resource MCP middleware** (`/.well-known/oauth-protected-resource/...` RFC 9728 metadata, 60-second ES256 audience-checked Bearer and DPoP verification, atomic DPoP `jti` replay prevention, instant grant-revocation checks, and live `role ∩ scope` enforcement with `WWW-Authenticate` challenges).
5. **Shared & personal workspace membership sync** with full-snapshot version-gap recovery, mid-pagination version-conflict rejection, product-removal closure & reopen, permanent `workspace-closed` handling, lost-removal reconciliation on login, and periodic sweep.

## Building & vendoring (SHA-256 pinned)

From the Imprim repository root:

```bash
node scripts/build-client.mjs   # writes dist/imprim-client.mjs
node scripts/build-worker.mjs   # writes dist/imprim-worker.mjs and dist/imprim-worker.d.mts
```

The first line of `dist/imprim-worker.mjs` (and `dist/imprim-worker.d.mts`) pins the version and digest:

```js
// imprim-worker 0.2.0 body-sha256 <64-hex-digest>
```

Copy `dist/imprim-client.mjs` and `dist/imprim-worker.mjs` (plus `dist/imprim-worker.d.mts` if using TypeScript — it imports `./imprim-client.mjs` directly) into your Worker repository. `imprim-worker` takes your `imprim-client` instance directly—no import path rewriting is needed.

## Quick start (Cloudflare Worker + D1)

Apply `D1_SCHEMA_SQL` (or `buildSchemaSql('myapp_')`) in a D1 migration, then wire the adapter:

```js
import { createClient } from './vendor/imprim-client.mjs';
import { createWorkerAuth, createD1Storage, WorkerAuthError } from './vendor/imprim-worker.mjs';

export default {
  async fetch(request, env, ctx) {
    const client = createClient({
      issuer: env.IMPRIM_ISSUER,
      clientId: env.IMPRIM_CLIENT_ID,
      clientSecret: env.IMPRIM_CLIENT_SECRET,
      redirectUri: `${env.APP_ORIGIN}/auth/callback`,
      resourcePrefixes: [`${env.APP_ORIGIN}/w/`]
    });

    const auth = createWorkerAuth({
      client,
      issuer: env.IMPRIM_ISSUER,
      origin: env.APP_ORIGIN,
      storage: createD1Storage(env.DB),
      sealingSecret: env.SESSION_SEALING_KEY, // required if storeIdToken: true
      storeIdToken: true,
      onUser({ sub, email, name }) {
        // Key local principals by `sub`, never by mutable email.
        return { sessionData: { name } };
      },
      mcp: {
        roleScopes: {
          owner: ['read', 'write', 'admin'],
          admin: ['read', 'write', 'admin'],
          member: ['read', 'write'],
          viewer: ['read']
        },
        resolveResource(req) {
          const match = new URL(req.url).pathname.match(/^\/(?:\.well-known\/oauth-protected-resource\/)?w\/([a-zA-Z0-9_-]+)\/mcp$/);
          if (!match) return null;
          const wsId = match[1];
          return {
            resource: `${env.APP_ORIGIN}/w/${wsId}/mcp`,
            resourceMetadataUrl: `${env.APP_ORIGIN}/.well-known/oauth-protected-resource/w/${wsId}/mcp`,
            scopes: ['read', 'write'],
            workspaceId: wsId
          };
        }
      },
      workspaces: {
        product: 'my-app',
        allowedKinds: ['team', 'personal']
      }
    });

    try {
      // Handles /auth/login, /auth/callback, /auth/logout,
      // /auth/imprim/backchannel, and /.well-known/oauth-protected-resource/*
      const authResponse = await auth.handleRequest(request, ctx);
      if (authResponse) return authResponse;

      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/')) {
        const session = await auth.requireSession(request); // enforces CSRF + Origin on mutations
        return Response.json({ sub: session.sub, email: session.email });
      }
      if (/^\/w\/[a-zA-Z0-9_-]+\/mcp$/.test(url.pathname)) {
        const mcp = await auth.authenticateMcp(request, { requiredScopes: 'read' });
        return Response.json({ sub: mcp.sub, role: mcp.role, scopes: [...mcp.effectiveScopes] });
      }
      return new Response('Not found', { status: 404 });
    } catch (error) {
      if (error instanceof WorkerAuthError) return auth.mcpErrorResponse(error);
      throw error;
    }
  },

  async scheduled(_event, env) {
    const storage = createD1Storage(env.DB);
    await storage.pruneExpired(Date.now());
  }
};
```

## Quick start (SQLite Durable Object)

Pass `ctx.storage` (which provides `sql.exec` and `transactionSync`) to `createDurableObjectStorage`:

```js
import { createDurableObjectStorage } from './vendor/imprim-worker.mjs';

// Automatically runs DO_SCHEMA_SQL (CREATE TABLE IF NOT EXISTS ...) on first construction.
const storage = createDurableObjectStorage(this.ctx.storage);
```

Set `{ initSchema: false }` if you run `DO_SCHEMA_SQL` explicitly inside `blockConcurrencyWhile`.

## Security invariants

- **Strict `sub` + verified email (or opt-in zero-PII):** Callbacks require non-empty `sub` and `email_verified === true` by default (`requireEmail: false` permits `email: null` for zero-PII apps without ever exposing an unverified email).
- **Duplicate cookie defense:** Auth cookies (`session`, `csrf`, `login`) reject duplicate `Cookie` header entries (`400 duplicate_cookie`) by default (`rejectDuplicateCookies: true | 'all' | false`, and `parseCookies(request, { rejectDuplicates })`) to prevent sibling-subdomain `__Host-*` cookie smuggling.
- **Custom cookie names & host-prefix control:** Pass `cookieNames: { session, csrf, login }` or `hostPrefix: false` when migrating existing apps with legacy cookie names; `__Host-`/`__Secure-` names are still rejected on non-HTTPS origins.
- **JSON logout & hybrid sessions:** `POST /auth/logout` returns `200 { ok: true, logoutUrl }` with clearing `Set-Cookie` headers when `Accept: application/json` (without `text/html`) or `{ json: true }`. Explicit `issueSession()` calls may omit `idToken` even when `storeIdToken: true` is enabled for OIDC callbacks.
- **Configurable MCP metadata headers & injectable clock:** Pass `mcp: { cors, cacheControl, headers }` (or per-resource/per-call overrides) on `handleProtectedResourceMetadata`, and an optional `now?: () => number` clock on `createWorkerAuth` for deterministic tests.
- **Closed-workspace tombstones:** A `workspace-closed` back-channel event for an unsynced workspace whose upstream returns `404` records a permanent `status: 'closed', finalClosed: true` tombstone.
- **Single-use login transactions:** The login cookie digest is consumed atomically before `/token` exchange; replaying a callback fails with `401`.
- **Safe return paths:** `next` / `returnTo` refuses protocol-relative URLs, backslashes, control characters, encoded slashes, and cross-origin URLs.
- **No silent local HTTP in production:** `devHttp: true` is refused (`503`) unless `origin` is `http://localhost` or `http://127.0.0.1`.
- **Atomic logout fences & revocation:** Back-channel `logout_token` and `revocation_token` commit `jti` deduplication and fences/denials atomically; `workspace` events record `jti` only after durable sync succeeds so transient failures stay retryable (`503`).
- **Role ∩ scope:** MCP requests intersect the verified token's `scope` with the principal's current local role permissions—a demoted user's existing token loses privileges immediately.
- **DPoP binding & replay:** Bound tokens (`cnf.jkt`) must use the `DPoP` scheme (never `Bearer`), and each proof's `(iss, cnf.jkt, dpop_jti)` hash is admitted atomically for 361 seconds.
