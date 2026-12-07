# Changelog

Each release lists the migrations it needs. Apply them in order, then deploy, as [Deploying](docs/DEPLOY.md)
describes. The client package's own changes are in [Clients](docs/CLIENTS.md).

## 2026-12-08

No D1 migration. Fully compatible with `imprim-client` `0.13.0` and `imprim-worker` `0.2.0` (no client upgrade required).

- **Formal typestate transition engine & OAuth/DPoP concurrency hardening.**
  - Introduces frozen explicit typestate transition tables and monotonic security guards in
    `apps/server/src/agents/lifecycle.mjs` covering authorization codes (`AUTH_CODE_TRANSITIONS`), RFC 8628 device
    grants (`DEVICE_TRANSITIONS`), delegated agent grants (`GRANT_TRANSITIONS`), refresh-token rotation families
    (`REFRESH_TOKEN_TRANSITIONS`), DPoP key-binding monotonicity (`DPOP_TRANSITIONS`), and strict scope attenuation
    (`assertAttenuatedScopes`), wired into `grants.mjs`, `guards.mjs`, `token.mjs`, `device.mjs`, `consent-write.mjs`,
    and `machines/endpoints.mjs`.
  - **DPoP downgrade / `jkt` swap fence (`guards.mjs`, `token.mjs`, `device.mjs`):** `liveGrantGuard()` now enforces
    `live.dpop_jkt` monotonicity atomically inside the D1 transaction so concurrent Bearer or mismatched-`jkt` requests
    can never downgrade or switch keys on an active grant.
  - **Concurrent agent code replay revocation (`token.mjs`):** Loser of a simultaneous `agent_codes` redemption race
    now checks `agent_consumed_codes` and revokes the grant + queues back-channel revocation (`agent_code_replay`,
    RFC 9700 §4.2.4).
  - **Device poll ended-workspace revocation (`device.mjs`):** `pollDevice()` now passes `bound` into
    `liveGrantGuard()` and atomically revokes + queues `workspace_access_ended` when workspace access ends between
    approval and device poll.
  - **Introspection & RFC 8693 `stillLive()` hardening (`machines/endpoints.mjs`):** Enforces DPoP binding
    monotonicity, `agent_max_grant_days`, `agent_access='on'`, `client_admissions`/platform-admin separation, and
    active `agent_scope_catalogue` membership.
  - Adds `tests/lifecycle-simulation.test.mjs` with exhaustive transition-table tests, 4 targeted concurrency/enforcement
    regressions, a 5,000-step seeded invariant oracle, and a 600-step multi-seed end-to-end simulation across the real
    Imprim server and `imprim-worker` RP middleware.

## 2026-12-06.2

No D1 migration. Fully backward-compatible dual-read for existing sealed signing keys and TOTP secrets.

- **Adopt SHA-256-pinned `@vibernt/worker-core` `v0.1.0` (`16d27b9`) for crypto, sealing, SSRF, and bounded fetch.**
  - Vendors zero-dependency `@vibernt/worker-core` `v0.1.0` under `apps/server/src/vendor/worker-core/` and verifies
    `manifest_sha256`, file byte lengths, file SHA-256 hashes, `body-sha256`/`types-sha256` headers, and zero `node:`
    imports in `scripts/check.mjs` (`npm run check`).
  - Migrates `apps/server/src/lib/crypto.mjs` (`safeEqual`, `seal`/`unseal` with `SEALING_KEY_PREVIOUS`, base64url,
    SHA-256, `randomToken`) onto `@vibernt/worker-core` (`timingSafeEqual`, `createKeyring` / `seal` / `open`): new seals
    emit `v1.<kid>.<iv>.<ct>` rotating AES-256-GCM envelopes while `unseal()`, `apps/server/src/oidc/keys.mjs`, and
    `scripts/reseal-secrets.mjs` preserve 100% dual-read compatibility for existing legacy JSON v1 sealed envelopes in
    live D1 storage.
  - Migrates `apps/server/src/realms/realm.mjs` (`publicHttpsUrl`), `apps/server/src/agents/metadata-http.mjs`
    (`publicAddress`, `boundedJson`, `metadataUrl`, `fetchJson`), and `apps/server/src/providers/upstream.mjs`
    (`boundedJson`) onto `requirePublicHttps`, `isPrivateOrReservedIp`, `readBoundedBytes`, and `boundedFetch`.
  - Keeps `packages/imprim-worker` `0.2.0` external contract, wire format, and zero-dependency bundle untouched.

## 2026-12-06.1

No D1 migration. Requires two new Workers `ratelimits` bindings (`AGENT_GRANT_LIMITER` at 60/60s and
`AGENT_CLIENT_LIMITER` at 3,000/60s) in each environment's `wrangler.local.jsonc` ([Deploying](docs/DEPLOY.md#bindings-reference)).

- **Zero D1 writes on agent token refresh rate limits.**
  - Moves `limitAgentGrant()` (`apps/server/src/auth/rate-limit.mjs`) off D1 `rate_limits` upserts onto Cloudflare's
    native Workers `ratelimits` bindings: `AGENT_GRANT_LIMITER` (`60` requests / `60 s` per grant) and
    `AGENT_CLIENT_LIMITER` (`3,000` requests / `60 s` per agent at each app, with a bounded in-isolate fixed-window
    counter when an app sets a non-default `agent_token_rate`). Eliminates 2 D1 writes per 60-second agent refresh while
    failing closed (`503 rate_limit_config`) if either binding is absent.

## 2026-12-06

Migration `0039_cost_indexes.sql` (10 additive `CREATE INDEX IF NOT EXISTS` statements, safe to apply before deploying
the new Worker). Hardens Cloudflare D1, Queue, and cron cost guardrails and syncs documentation across the repository.

- **Single-scheduler outbox backoff & DLQ guard.**
  - `recordDeliveryError()` atomically clears `queued_at` when advancing `attempts` and `next_attempt_at`, and the Queue
    consumer `queue()` calls `message.ack()` once backoff is durably recorded in D1—making D1 `next_attempt_at` the
    single retry scheduler so failing RPs never trigger duplicate queue+cron deliveries or flood the dead-letter queue
    (transient D1 errors recording the failure still fall back to `message.retry()`).
- **Zero full-table scans (`0039_cost_indexes.sql`) & tiered cron cadence.**
  - Adds covering partial `*_outbox_pending_id` indexes across all four outboxes (`WHERE delivered_at IS NULL AND
    delivery_state!='expired'`) so `dispatchOutbox` and `expireBacklog` never scan 30-day expired rows.
  - Splits `OR` predicates in `sweepGrants` (`agent_grants`), `workspace_invitations`, and `signup_requests`, and adds
    `workspace_invitations_{revoked,accepted}`, `signup_requests_{decided,verified}_retention`,
    `seen_devices_last_seen(last_seen, user_id, device_hash)`, and `users_realm_id(realm_id, id DESC)`—verified with an
    `EXPLAIN QUERY PLAN` regression suite (`tests/cost-guardrails.test.mjs`) asserting zero table `SCAN`s.
  - Tiers `scheduled(env, event)` by `event.scheduledTime`: every minute dispatches due outboxes only; every 15 minutes
    runs `keySweep` and short-lived expiry sweeps; hourly runs 30d/90d/400d retention sweeps.
- **Hot-path write throttles & docs sync.**
  - Throttles `last_used` updates on `agent_grants`, `agent_clients`, and `service_clients` to at most once every five
    minutes (matching `sessions.last_seen`), and skips no-op `signing_keys` `UPDATE`/`DELETE` statements in `sweepRing`
    when no key needs retiring or deleting.
  - Removes obsolete `docs/SECURITY_PASS.md` and refreshes all guides (`README.md`, `docs/*`,
    `packages/imprim-client/README.md`, `apps/web/README.md`, `examples/mcp-probe/README.md`) for `imprim-client`
    `0.13.0`, `imprim-worker` `0.2.0`, and Fire `v0.19.3`.

## 2026-12-05.2

No migration (all `imprim-worker` `0.2.0` additions remain compatible with existing `0.1.0` D1/DO schemas). Upgrades
Fire to `v0.19.3`, deepens `fire-design/app-shell` adoption in `apps/web`, and releases `imprim-worker` `0.2.0`.

- **Fire `v0.19.3` (`9876d57`) and `fire-design/app-shell` cleanups.**
  - Upgrades `fire-design` from `v0.19.1` (`79c36cd`) to `v0.19.3` (`9876d57`) across the root and `apps/web` packages,
    picking up `v0.19.2`/`v0.19.3` `fire-design/app-shell` enhancements (`#48`), `#49` `fd-graph` edge visibility,
    `data.css` `[data-stack-only]` flex/grid preservation, and zero template audit warnings; refreshed `docs/fire/` and
    rebuilt Fire static and slim web assets.
  - Updates `apps/web` to use cast-free `createFireLight<T>` from `fire-design/app-shell/screen`, `iconMode: 'svg'` from
    `fire-design/app-shell/chrome`, `readCookie` from `fire-design/app-shell/api`, and declarative `allow` +
    parameterized template-literal REST parity in `apps/web/scripts/contracts.test.mjs`.
- **`packages/imprim-worker` (`0.2.0`, backwards-compatible).**
  - Emits sibling-friendly TypeScript declarations (`dist/imprim-worker.d.mts`, importing `./imprim-client.mjs` with a
    `types-sha256` header) alongside `dist/imprim-worker.mjs` from [scripts/build-worker.mjs](scripts/build-worker.mjs).
  - Adds configurable `cors`, `cacheControl`, and `headers` overrides on `handleProtectedResourceMetadata` (defaults
    unchanged), optional injectable `now?: () => number` clock across `createWorkerAuth`, and `'temporarily_unavailable'`
    / `'unavailable'` to `RETRYABLE_IDENTITY_CODES` in `backchannel.mjs`.
  - Adds explicit `cookieNames: { session?, csrf?, login? }` and `hostPrefix?: boolean` for existing cookie schemes.
  - Adds duplicate-cookie smuggling defense (`parseCookies(req, { rejectDuplicates })`, enabled by default for auth
    cookies via `rejectDuplicateCookies: true | 'all' | false`) and opt-in zero-PII `requireEmail: false` (`email: null`
    across Memory, D1, and SQLite DO storage without schema changes).
  - Adds JSON logout responses (`200 { ok: true, logoutUrl }` + clearing `Set-Cookie` headers) when `Accept: application/json`
    (without `text/html`) or `{ json: true }`, allows explicit `issueSession()` calls to omit `idToken` even when
    `storeIdToken: true`, and writes permanent `status: 'closed', finalClosed: true` tombstones when `workspace-closed`
    arrives for an unsynced workspace whose upstream snapshot returns `404`.

## 2026-12-05.1

No migration for Imprim itself (apps adopting `imprim-worker` apply `D1_SCHEMA_SQL` / `DO_SCHEMA_SQL` or
`buildSchemaSql()` to their own database). Adds the zero-dependency `imprim-worker` (`0.1.0`) Cloudflare Worker adapter,
upgrades Fire to `v0.19.1`, and adopts `fire-design/app-shell` helpers in `apps/web`.

- **Fire `v0.19.1` and `fire-design/app-shell` adoption.**
  - Upgrades `fire-design` from `v0.18.0` (`f3dcdc1`) to `v0.19.1` (`79c36cd`) across the root and `apps/web` packages,
    picking up `0.18.1` `.fd-select > select::picker-icon` / narrow subnav focus-ring / `palettes.format()` precision
    fixes, `0.19.0` primitives, and `0.19.1` `fire-design/app-shell` + standalone `themeToCss()` + `data-fd-preload`.
    Refreshed `docs/fire/` reference docs and rebuilt Fire static and slim web assets.
  - Adopts `createFireLight` (`fire-design/app-shell`) in `apps/web/src/lib/fire-light.ts`, `fire-design/app-shell/css`
    in `apps/web/src/main.ts` (replacing the 26-tag manual `display: contents` list in `apps/web/src/app.css`), and
    `fire-design/app-shell/testing` (`checkScreenContracts` + `checkRestPathParity`) in
    `apps/web/scripts/contracts.test.mjs`. Keeps Imprim's custom `router.ts`, `api.ts`, `AccountScreen`/`AdminScreen`,
    and classic `boot.js`/`head.js` pre-paint guards for 5-locale i18n, OAuth/MFA redirects, `keepalive` held actions,
    and JS-off auth continuations.
- **`packages/imprim-worker` (`0.1.0`).** Reusable Cloudflare Worker adapter built on `imprim-client` (`0.13.0`+),
  with deterministic single-file vendoring via [scripts/build-worker.mjs](scripts/build-worker.mjs) (`npm run build:worker`,
  writing SHA-256-pinned `dist/imprim-worker.mjs`), full TypeScript declarations ([index.d.ts](packages/imprim-worker/index.d.ts)),
  [README](packages/imprim-worker/README.md), [MIGRATION.md](packages/imprim-worker/MIGRATION.md), and reference in [Clients](docs/CLIENTS.md):
  - OIDC Authorization Code + PKCE login/callback/logout handlers with strict `sub` + `email_verified` enforcement,
    single-use login transactions, and safe same-origin return-path validation.
  - 7-day HttpOnly session + CSRF cookie middleware (`__Host-` on HTTPS, `Origin` + `Sec-Fetch-Site` + double-submit
    checks, optional AES-256-GCM sealed `id_token` storage) with Memory, Cloudflare D1, and SQLite Durable Object storage adapters.
  - Back-channel webhook handler (`/auth/imprim/backchannel`) for `logout_token`, `revocation_token`, `user`, and
    `workspace` events with atomic `jti` deduplication and `waitUntil` profile refresh.
  - Protected-resource MCP middleware (RFC 9728 metadata, 60-second ES256 Bearer/DPoP verification, DPoP `jti` replay
    prevention, grant-revocation checks, and live `role ∩ scope` enforcement) plus shared/personal workspace sync.
  - Added four test suites (`tests/imprim-worker-oidc.test.mjs`, `tests/imprim-worker-backchannel-mcp.test.mjs`,
    `tests/imprim-worker-workspaces-storage.test.mjs`, and `tests/imprim-worker-workerd.test.mjs` running inside real `workerd`).

## 2026-12-05

No migration. Upgrades Fire to `v0.18.0`.

- **Fire `v0.18.0`.** Upgrades `fire-design` from `v0.17.3` to `v0.18.0` (commit `f3dcdc1`), adding the frosted glass
  surface dial (`data-surfaces="glass"`), the `Glass` option in Branding's Tweaks panel, and the tenth named look
  (`frost`), plus Fire's mobile `.fd-workbench` and narrow docs-specimen fixes. Imprim's Branding look engine inherits
  `surfaces: "glass"` automatically; refreshed `docs/fire/` reference docs and rebuilt Fire static and slim web assets.

## 2026-12-04.2

No migration. UI/UX polish, hosted-page edge cases, offline `SEALING_KEY` reseal CLI, Worker cleanups, and i18n polish.

- **Branding & admin console polish.**
  - Branding's live preview card now matches the real sign-in card layout (`.fd-brand` header above `.fd-corners`,
    left-aligned stack, heading, email field, and primary button), warns before leaving with unsaved changes
    (`beforeunload` + Fire dialog on SPA navigation), and positions inline save errors cleanly above the sticky Save
    bar on phones.
  - Admin **User Merge** no longer asks to type the source user's email twice: step 1 asks only for the surviving user
    ID, keeping the typed email confirmation on the final Merge Review screen.
  - Client drafts can now be deleted from the client editor (`POST /admin/api/clients/:id/delete-draft`, audited as
    `admin_client_draft_delete`).
- **Hosted sign-in, JS-off, and wide app logos.**
  - Native JS-off `POST /login` now handles email-link, sign-up, and password submissions directly with full Origin,
    browser-cookie, Turnstile, and rate-limit checks, re-rendering inline errors when needed.
  - Hiding unavailable passkey buttons on browsers without WebAuthn also hides any orphaned `"or"` divider; dynamic
    client-side validation errors match SSR `field()` and `callout()` markup.
  - App-list 36px square tiles only use square `mark` assets (falling back to the app's dot-matrix/letter initial when
    no `mark` is set instead of squeezing wide horizontal lockups).
- **Offline `SEALING_KEY` rotation CLI & Worker cleanups.**
  - Added zero-dependency [scripts/reseal-secrets.mjs](scripts/reseal-secrets.mjs) to unseal and re-encrypt D1
    `signing_keys` and `mfa_factors` exports offline under a new `SEALING_KEY` (reading keys from env/files only, with
    stale-row guarded SQL updates and `--skip-already-resealed`), documented in [Operations](docs/OPERATIONS.md).
  - `ownIdToken()` now reads public JWKs via `publicJwks()` without unsealing private keys; `github-profile.mjs`
    rejects oversized responses early; `claimMailbox` flushes back-channel outboxes immediately via `ctx.waitUntil`;
    WebAuthn registration derives a deterministic 32-byte SHA-256 handle for imported `user.id` values over 64 bytes;
    `/admin/login?next=` is validated and preserved across admin sign-in, email confirmation, and MFA.
- **Localization polish & non-English browser tests.**
  - Trimmed `/v1/i18n/<locale>.json` to the 256 SPA-used message IDs (~82% smaller JSON payloads) with an automated
    zero-drift check (`apps/server/src/i18n/web-keys.mjs`, enforced by `npm run check`).
  - Polished register and terminology consistency across `de`, `es`, `fr`, and `pt-BR`, and added non-English
    Playwright smoke tests covering Account Security, Sessions, Agents, and Workspaces at 375px across all four
    languages.

## 2026-12-04.1

No additional migration beyond `2026-12-04` (`0036_code_snapshots.sql`, `0037_outbox_backoff.sql`, `0038_indexes.sql`,
and MCP probe `0002_workspace_events_and_dpop.sql`).

- **Fire `v0.17.3`.** Upgrades `fire-design` from `v0.17.2` to `v0.17.3` (commit `0c780d9`), picking up the slim-build
  tree-shaking fix that drops unused `fd-workbench`/`fd-trace` CSS from slim bundles that do not use them. Rebuilds
  the Fire static and slim web assets.
- **UI, UX, and accessibility fixes (Section D audit).**
  - Deferred held-action (Undo) errors now always show a danger toast even if the user navigated to another SPA route.
  - Brand name (`realmName`) is now used consistently in `/v1/me`, `/logout`, and sign-in refusals; RP-initiated
    `/logout?client_id=...` retains the app's branding; SSR `/assets/theme.css` includes a content-hash `?v=` query
    param so branding updates apply immediately.
  - Passkey-only users on `/mfa` now see **Confirm with a passkey** as the primary step instead of an authenticator-app
    code prompt; first-passkey setup in Account Security shows one-time recovery codes before naming the passkey;
    cancelling passkey registration shows a neutral toast instead of a green success toast.
  - Standardized remaining admin `"Two-step verification"` labels to `"Second step"`, hid user action menus on
    already-deleted users, kept Profile's **Save language** button visible while editing Name, warned in Client Editor
    when **Show to everyone** is enabled without an App sign-in URL, changed empty `/login` heading to **Sign in from
    your app**, labeled consent replacement radios as **Replace {name}**, focused refusal headings safely on
    `showSignInRefusal`, and passed full validation attributes onto multiline `<textarea>` fields.
- **CI test reliability & doc fix.** Keeps a ref'd timer in the synthetic `AbortSignal.timeout` mock test so Node 22's
  event loop stays alive until abort fires; dismisses the `"Cancelled"` toast before reopening the phone row menu in
  the account smoke test; corrects the documented `imprim-client` default `timeoutMs` (`10 s`) in
  [Clients](docs/CLIENTS.md).

## 2026-12-04

Migrations `0036_code_snapshots.sql`, `0037_outbox_backoff.sql`, `0038_indexes.sql`. All three are additive or
backward-compatible and safe to apply before deploying the new Worker. If you run the staging
[MCP probe](examples/mcp-probe), apply its new migration `0002_workspace_events_and_dpop.sql` before redeploying it.
Includes `imprim-client` `0.13.0` and Fire `v0.17.2`.

- **Authorization-time claims are snapshotted when the code is issued.** `auth_time`, `amr`, `mfa_at`, `method`,
  `google_hd` and `sid` are recorded on the authorization code (`0036_code_snapshots.sql`), so a later session change
  before `/token` does not rewrite the ID token. Remembered browsers (`trusted_devices`) are now scoped per
  `(device, client_id)` so trusting a device for one app does not overwrite another app's trust.
- **Stricter MFA, passkey, and authentication boundaries.**
  - Authenticator TOTP codes are rejected against replay within their 30-second step window; enrolling a new
    authenticator requires a fresh primary sign-in; recovery-code attempts share the MFA rate limit.
  - Passkeys require user verification (`uv=1`, `userVerification: 'required'`), check the sign counter for cloning
    regresses, refuse duplicate credential IDs, and reject unsupported COSE algorithms.
  - Sign-in strips trailing dots from hostnames, enforces the realm's allowed methods on every flow, rejects password
    verification against disabled or unverified accounts, and sets `SameSite=Lax` and `Cache-Control: no-store` on
    authenticated responses.
  - OIDC `/authorize` validates `max_age`, `nonce` length, `redirect_uri` fragments, `request_uri`, and `client_id`
    length; `/token` rejects cross-realm/cross-client codes and enforces PKCE consistently; logout hints verify exact
    key algorithm (`ES256`/`RS256`) and reject `none`/HMAC.
- **Agents, machines, and shared workspaces.**
  - Removing a product from a workspace runs full teardown for affected members: removes `source='workspace'`
    admissions, queues back-channel logout, revokes live agent grants on that product's resources, and disables that
    app's workspace machine clients.
  - Blocking and unblocking a person, or merging a duplicate into a kept account, no longer permanently disables the
    kept person's approved machine clients (tokens still pause automatically while blocked); only permanent events
    (account deletion, merged source account, mailbox claim, workspace removal/demotion/close) disable them.
  - Account self-deletion and admin user deletion refuse (`409 workspace_held`) if the person's personal workspace has
    an active hold, and refuse (`409 last_owner`) if the person is the sole owner of an active team workspace.
  - Realm admins performing workspace product changes or close through an app (`workspace_admin='on'`) must have a
    second factor on their live session; otherwise Imprim returns `403 mfa_required` asking them to confirm it.
  - Agent consent, device flow, and dynamic registration enforce strict HTTPS/loopback callback validation, SSRF
    protections on client metadata fetches, DPoP `ath`/replay/private-key checks, and scope intersection against live
    membership.
- **Operations, signing keys, outbox backoff, and admin RBAC.**
  - Signing-key decryption failures (`OperationError`) check whether any other unretired key opens under `SEALING_KEY`
    (or optional `SEALING_KEY_PREVIOUS` for offline key rotation): if none open, Imprim fails closed (`503
    key_unavailable`) without retiring keys; if another key opens, only the single damaged key is retired and replaced.
  - Failed back-channel deliveries across all four outboxes retry with exponential backoff (`0037_outbox_backoff.sql`)
    and are re-queued by the scheduled sweep. Retention sweeps prune expired `app_sessions`, `machine_client_requests`,
    `workspace_invitations`, `signup_requests`, delivered/expired outboxes, and stale extra `seen_devices` rows (while
    keeping at least the newest seen-device row per active user so returning users still get new-device alerts).
  - Added 22 D1 indexes (`0038_indexes.sql`) across auth, MFA, audit, workspace, machine-client, and outbox tables.
  - Realm admins cannot modify or act on platform admins; concurrent branding saves return `409 conflict` instead of
    a server error; admin session revocations and user/workspace mutations enforce atomic assertions.
- **Fire `v0.17.2` and interface fixes.**
  - Upgraded Fire from `v0.16.0` to `v0.17.2` (commit `c9dc106`), enabled `--copy` in `apps/web/scripts/lint.mjs`, and
    mapped every reviewed screen to its Fire reference template via `follows` in `apps/web/scripts/fire-review.test.mjs`.
  - Fixed the `heading-skip` warning on `/account/apps`, unregistered `<fd-icon>` buttons on authenticator/password
    setup, zero-count recovery-code plural wording across all five languages, callout/filter/disclosure icons,
    `aria-disabled` + `.fd-reason` on workspace leave, `aria-describedby` on disabled row-menu items,
    `mfa_enrolment_required` redirects in the web API client, forced dark/light SSR logo selection, custom brand
    favicons on the SPA shell, and the SSR app-shell skip link.
  - Fixed email buttons so the full padded button area is clickable rather than only the text.
- **`imprim-client` `0.13.0`.** Adds `timeoutMs`, `verifyWorkspaceEventToken` / `handleWorkspaceEvent`, `'passkey'` and
  custom provider slugs in `startLogin`, `dpopSigningAlgs`, stricter DPoP/redirect validation, concurrent JWKS refresh
  deduplication, and TypeScript return-type fixes ([Clients](docs/CLIENTS.md)).

## 2026-12-03.2

No migration.

- **Sign-out reaches every app after a fresh sign-in** ([#3](https://github.com/Vibernt/imprim/issues/3)). When an app
  forced a fresh sign-in (`prompt=login`, a lapsed `max_age`, or a method it does not accept), Imprim started a second
  session and lost track of the first. "Sign out" then told only the apps of the second, and the others stayed signed
  in. A fresh sign-in by the same person in the same browser now continues the session: the `sid` that apps hold stays,
  with new cookies, a new `auth_time` and the new sign-in's own method, second step and administrator scope. An app's
  logout link with its earlier ID token works again too. A refused sign-in changes nothing, and a different person
  still gets a session of their own.
- **Associations are renewed.** Back-channel logout finds an app for 30 days after its last token exchange, not its
  first. An ID token used as an actor token for workspace calls is accepted for 30 days from its issue.
- Sessions left behind before this release cannot be linked. They expire within 30 days, or end with "Sign out other
  sessions" on the account's Sessions page.

## 2026-12-03.1

No migration. The admin console's sign-in only.

- **The admin sign-in shows which realm it manages.** Every step of `/admin/login`, the second step included, has the
  realm's mark with its name and host above the heading. A realm without a mark shows its dark logo, and one with
  neither shows its initial in dots. The page keeps Imprim's own dark look.

## 2026-12-03

Migration `0035_email_link_moves.sql`. **Email links now work in any browser by default.** Set a realm's
`email_links` to `same_browser` before you deploy to keep the old rule. Administrators sign in at `/admin/login`;
update bookmarks and health checks that expect `/login`.

- **Email links open in any browser.** People ask on a laptop and open the mail on a phone, and were refused. With
  `email_links: "any_browser"`, the default, a sign-in, sign-up or set-password link works in whichever browser opens
  it. The page names the app and the address first. Only the browser that confirms is signed in; the one that asked
  gets nothing, and loses the request. The app then starts a fresh sign-in at its `initiate_login_uri`, because its
  own state belongs to the first browser. The trade: anyone holding an unused link within 15 minutes can sign in as
  that address ([Security](docs/SECURITY.md#email-links-in-any-browser)). Administrator links, agent and device
  requests and email changes still need the browser that started them.
- **Three kinds of sign-in screen, kept apart.** The admin console has its own page at `/admin/login`, always dark,
  in Imprim's own look, with its own emails. `/login` without an app lists the realm's apps in the realm's brand and
  has no email field, so a customer no longer asks for a link that never comes. App pages keep the app's brand
  ([Configuration](docs/CONFIGURATION.md#three-kinds-of-sign-in-screen)).
- **Short headings, left-aligned cards.** Headings are plain ("Sign in", "Check your email") and never hold a brand
  name or an address; those are in the message. Everything in a card shares one left edge. Footer links stay on one
  line. A custom `sign_in_heading` still wins.
- **Messages for people.** Every refusal a person can meet says what happened and what to do next, in five languages,
  instead of protocol terms. Errors show at the top of the form or on the field. Every error page has a way on.
  Cancelling Google or GitHub returns to the same sign-in. An unknown address shows "Page not found". Error codes
  and the English descriptions that developers read are unchanged.
- **Words follow the task.** A sign-up link says "Create an account" and a password link "Set your password" in the
  email, on the check-email page and when opened. Adding a second step during sign-in is one task per view, and
  recovery codes have the card to themselves. "Second step" is the one name for it.
- **App names and initials.** An app without a name is shown the same way everywhere. Apps whose names begin with the
  realm's name no longer all get the same letter.
- **Fixed:** a wrong code while setting up an authenticator app, and signing out after the session had ended, showed
  raw JSON. Invitation emails name apps, not product ids. Dates and countries in emails are written out.

## 2026-12-02

No migration. Fire only.

- **Fire 0.16.0.** Imprim moves from Fire 0.15.1 to 0.16.0. Fire adds a folder tree, a video player, citation
  times, a static docs page and a "changed" state for decisions; Imprim's screens use none of them yet, so nothing
  in its markup changes. Fire's new labels for decisions, the video player and citation times are translated in
  every supported language, so they read correctly if a screen adopts them.

## 2026-12-01.1

No migration. Fire only.

- **Fire 0.15.1.** A row confirmation in a table wider than the screen (the console's tables on a phone) keeps its
  question and both buttons in view while the table scrolls sideways. Nothing to change in Imprim's markup: the one
  cell it hides on a phone, a client's id, already shows in the row's title.

## 2026-12-01

No migration. The account app, the console and Fire.

- **Fire 0.15.0.** Imprim moves from Fire 0.14.1 to 0.15.0. Disabled buttons keep a visible edge and a readable
  label, in dark too; icons in inline links sit in the line of text; stacked tables label rows that Lit renders after
  load; an empty state placed in a queue fills it. Links that open a new tab now tell screen readers so, in every
  supported language (Fire's new `link.new-tab` label).
- **Sessions follows Fire's Devices and sessions screen.** The account Sessions page lists signed-in sessions in a
  table that stacks on a phone: device and how it signed in, where, last active and when the session ends.
  Signing out one session is confirmed in its row ("Sign out device"), and the row stays, marked "Signed out", until
  the page is next loaded. Signing out every other session still waits a few seconds with Undo. `GET
  /v1/account/sessions` now returns each session's `expires_at`.
- **Branding's preview links** put their icon after the text, as Fire's inline links do.
- The 2026-11-30.1 section of this changelog lost its heading in the last release; it is back.

## 2026-11-30.2

No migration. Emails only.

- **The logo in emails shows again.** A brand's PNG or JPEG logo went to the `send_email` binding as a base64
  string, and Cloudflare Email Sending wrote that part as quoted-printable with no data, so every client showed a
  broken image (the `Content-ID`, disposition and type were right). The logo now goes as bytes and arrives as a
  base64 part; a live test sent the same PNG both ways and only the bytes rendered. The branding page's sample email
  encodes the bytes for its `data:` preview as before.

## 2026-11-30.1

No migration. The admin console only.

- **Sign-up requests: the empty state is centred.** "No requests waiting" sat inside the queue's flex row, so it
  shrank to its text and was drawn at the left of the page. It now has its own band, as in Fire's decisions
  template, and is centred in the content area at every width. A smoke test checks it stays out of the queue.

## 2026-11-30

No migration. The hosted second-factor pages only.

- **Recovery codes on the hosted second-factor pages work as in the account app.** Adding a first passkey on
  `/account/mfa`, including during sign-in, shows its ten recovery codes in Fire's recovery-codes list with Copy all
  and Download (`imprim-recovery-codes.txt`), and keeps them on screen until the person chooses "I’ve saved these";
  then it asks for the passkey's name. Before, they appeared once as a line of text in the error notice. Turning on
  an authenticator app and generating new codes use the same list. Focus moves to the codes when they appear, and
  Copy all is announced to screen readers.
- **Done after new codes keeps the sign-in.** Generating new codes during sign-in returns to the sign-in step, not
  the plain account page.

## 2026-11-28

No migration. The account and console screens only.

- **Fire v0.14.1.** Its logo field previews the chosen file as a `data:` URL, so it works under Imprim's
  `img-src 'self' data:` policy. `docs/fire`: GUIDE, WRITING, AGENT-RULES, CLASSES and VOCABULARY from the tag.
- **Branding's logo uploads use Fire's logo field**: one row per logo with a preview of the saved or chosen image,
  Remove, and the error line. The same types (SVG, PNG, JPEG, WebP) and 0.25 MB limit are checked before anything
  is read or sent; uploads still go through Imprim's asset API, and removal is saved with the rest of the branding.
- **List rows wrap cleanly on a phone.** On Security, Sessions and Agents, dates such as "last used" now sit in the
  row's description and wrap from the left, instead of hanging under the row on the right.

## 2026-11-27.3

No migration.

- **Realm administrators can use their realm's apps.** Only a `platform` administrator's address is kept out of app
  sign-in, admission and self-serve sign-up, because a platform administrator can change every realm's roster and
  keys. A `realm` administrator signs in to that realm's apps like anyone else, under the app's own admission rules;
  the console still needs its own administrator sign-in and second factor. A platform address that proves control
  (a clicked link, a password, a passkey, Google, GitHub or a registry provider) sees "This address manages {realm},
  so it can't sign in to apps. Use another address." An email-link request stays neutral and sends nothing.
- **Invite-only apps say so.** Where an app admits by invitation and self-serve sign-up is not available, the sign-in
  and check-email pages say "{app} is invite-only for now. Use the address you were invited with, or ask the person
  who invited you." and "Create an account" is not offered. A Google, GitHub or registry sign-in that is refused
  says why: not invited (the "No {app} account yet" page where sign-up is available), an administrator address, or
  account unavailable.
- **Refused sign-ins leave a trace.** Every refused sign-in and every email-link request that sends no link logs one
  `sign_in_refused` line with a reason (`not_invited`, `admin_address`, `account_unavailable`, `invalid_credentials`,
  `rate_limited`, `turnstile_failed`, `link_skipped`), the method, app and realm, and a masked address with its
  SHA-256 hash. Those past rate limiting and Turnstile also write a `sign_in_refused` audit row, shown in the
  console's Audit log as "Sign-in refused".
- **Operator commands.** `scripts/operator.mjs` writes reviewable SQL, with the same audit rows the app writes, to
  invite or uninvite an address for an app, add or remove a realm administrator, and set an app's sign-up policy
  (`--version` of the reviewed client). Adding a platform administrator whose address already uses an app in that
  realm fails unless `--allow-app-user` is given; `scripts/realm.mjs` does the same check.

## 2026-11-27.2

No migration. The account and console screens only; no server or API change.

- **Fire v0.14.0.** Its new row confirmation (`fd-confirm-row`) asks inside the item's own row before something
  that cannot be taken back: removing your last second factor, new recovery codes, revoking an agent, disabling a
  machine client, deleting a service client, revoking a signing key, removing a realm administrator. Machine
  clients, service clients and signing keys still ask you to type their id. `docs/fire`: AGENT-RULES, GUIDE,
  WRITING, CLASSES and VOCABULARY from the tag.
- **Actions you can take back wait 5 seconds with Undo** before anything is sent: signing out a session or an app,
  forgetting a browser, removing one of several second factors, removing a workspace member, revoking an
  invitation, removing a product. Leaving the page sends them at once, and they still arrive. Row actions are
  menus.
- **Sign-up requests** are a queue: one request open at a time, with what it changes, who it touches and the
  evidence. **Create workspace** and **Decline** wait 10 seconds with Undo; leaving the page sends nothing. You no
  longer type the email. Other statuses are a read-only table.
- **User detail** and **Workspace detail** in the console show status and an actions menu in the page head, with
  details in a side panel.
- **Loading** shows the shape of each screen under its title, and the first load shows the app's outline instead
  of a blank page.
- **The account area** uses one list style on Security, Sessions and Agents; empty states sit in their cards;
  controls that are off say why. "Two-step verification" is the one name, and page titles match the menu.
- A skip link on every account and console page, tabs and a side preview on Branding, and date fields in the audit
  filter.

## 2026-11-27.1

No migration.

- **Workspaces in the account.** Where a realm has shared workspaces on, someone who belongs to an active workspace
  sees **Workspaces** in their account (after Apps; on a phone, the tab bar is Apps, Workspaces, Agents, Security and
  More). The list shows each workspace's kind, the person's role, member count and apps. A workspace's page shows its
  members, and for admins and owners its open invitations (re-send, revoke), an invite form, role changes and
  removal, each confirmed on the page. Owners rename it; any member can leave it, except the last owner. Apps are
  shown, not changed, and a workspace cannot be closed here. Personal workspaces show only their owner and apps.
- **The account workspace API**, `/v1/account/workspaces`, with the session, the CSRF token and the issuer's
  Origin. It uses the same guarded writes as apps and the console, so the same role rules, events and access teardown
  apply, and it audits with `source: "account"`. A realm administrator has only their member role here. A
  workspace the person does not belong to is not found.
- **Invitation links never lead to the administrator sign-in.** An invitation from the account or the console links
  to the sign-in address of one of the workspace's apps: the one the inviter signed in to most recently, otherwise
  the first by name. An app's invitation links to that app. **When no such app has a sign-in address
  (`initiate_login_uri`), the invitation is refused with `409 no_sign_in_address`**, including from
  `POST /v1/workspaces/{id}/invitations` for an app with no address; give each app its sign-in address.
- Apps can link to `/account/workspaces/{id}` from their own team screens ([Integrating](docs/INTEGRATE.md)).

## 2026-11-27

Migration: `0034_provider_signup.sql` (the purpose and workspace name of a provider start, and the provider account
waiting on a sign-up link or request).

- **Sign up with Google or GitHub.** When an app offers self-serve sign-up and lists Google or GitHub among its
  sign-in methods, **Create an account** shows **Sign up with Google** and **Sign up with GitHub** beside the email
  form, carrying the optional workspace name (`POST /v1/auth/google/signup`, `POST /v1/auth/github/signup`, with the
  issuer's Origin and the original browser).
- **The email is proven first.** A Gmail address, or one whose domain is Google's hosted domain, finishes sign-up at
  once. GitHub and other Google addresses get a sign-up link by email; nothing is created until it is opened in the
  same browser. The provider account is linked in the same write that creates the account and workspace, or when an
  administrator approves the request (skipped, and recorded, if someone else has linked it meanwhile). Sign-up
  requests and their notification show how the person signed up.
- **No account yet.** Someone who signs in with Google or GitHub on an app they have no access to, where sign-up is
  open to them, sees "No {app} account yet" with **Create an account** (`/login?request_id=…&view=signup`) and
  **Sign in another way**, instead of "Account unavailable". Nothing is written. Where sign-up is unavailable, and
  for blocked or merged accounts, the refusal is unchanged.
- **Fire v0.13.2.** Loading placeholders are easier to see and wait 160 ms before they show, so a fast load does not
  flash one. Opening a dialog no longer shifts a page that has no scroll bar. No Imprim markup or script changes.
- `docs/fire`: AGENT-RULES, GUIDE and CLASSES from the tag. Agent instructions now ask every screen to
  name the Fire reference screen it follows; a Fire proposal is written with `fire propose` and shown to the
  maintainer, who decides whether it is filed publicly.

## 2026-11-26.4

Migrations: `0031_hosted_app_access.sql` (an app's `listed` setting, the workspace-access step),
`0032_account_activity.sql` (each app's last sign-in per person) and `0033_client_drafts.sql` (client drafts).

A design release: every screen was reviewed against Fire at phone and desktop width, light and dark, in English and
German, and the findings were fixed.

- **Your apps.** Pages that end or stop a sign-in list the person's own apps (those they can open now) as rows with
  the app's mark and an optional one-line description (`branding.summary`, translatable). Signed out, they list only
  apps marked **Show to everyone** (`listed`, on by default). With exactly one app, "You're signed in" and an expired
  sign-in go straight to it (never for administrators, never after signing out).
- **Account › Apps** shows the person's apps as cards that open them. Sessions › Apps adds Open beside Sign out.
- **Workspace members.** A member refused by a shared app because their team has not added its product sees
  `/workspace-access`, which says whom to ask, then returns the usual `access_denied`.
- **Which account.** Second factor, agent consent, workspace pages and device codes show "Signed in as …" with
  **Not you?** (`POST /switch-account`), which signs out and restarts the same sign-in.
- **Sign-in pages** keep the app's branding through every step (check email, set password, second factor, consent and
  their results); provider buttons carry Google's, GitHub's, Microsoft's and Apple's marks (see NOTICE); sign-in,
  passkey and second-factor errors appear as a notice; the consent page's phishing warning is one line above the
  buttons, permissions lead with their names, and decision buttons fill the width on phones.
- **Account › Agents** shows active connections as compact rows (app, workspace by name, where approved, last used)
  with a menu for Rename and Revoke and the details folded under each; ended connections are folded away with the
  reason. Times are local. Profile and Security are reorganised; unknown account and console addresses show "Page not
  found".
- **Console.** Its own tab bar on phones and tables that stack; readable user records and audit events with event
  type and time filters; Register client asks only for the essentials and keeps a draft until a back-channel URL is
  set; workspace and agent settings show only when they apply; Settings is now Configuration; one Save bar on Branding.
- Fixes found by the review: a client saved in the console no longer comes back with an empty scope list in the
  form; an open audit filter no longer closes when the list reloads; a failed client save no longer covers the Save
  button.

## 2026-11-26.3

No migration. Documentation only.

- Integrating: one resource for every workspace, readable resource names, and workspace machine clients for
  unattended workers; consent lets people leave scopes out.
- Security: the live checks of release 2026.11.26.2 on staging (workspace choice, resource names, machine clients).
- Shared workspaces: the status line names migration `0030`.

## 2026-11-26.2

Migrations: `0029_agent_workspace_choice.sql` and `0030_workspace_machine_clients.sql`. Client 0.12.0.

- A shared-workspace app can publish one agent resource URL for its product. The person chooses a workspace at
  consent, and the grant and its access tokens carry `workspace_id`. Losing access to that workspace revokes the
  grant. Apps can filter their grant list by workspace.
- Registered workspace resources can have a readable name. Consent and Connected agents show the name and the URL.
- Shared apps can request an unattended machine identity for one workspace. An owner or admin reviews the resources,
  scopes and public keys on Imprim and stays accountable for the machine. Workspace machine tokens include
  `workspace_id` and `accountable_sub`. Account › Agents lets the approver renew or disable it.
- MCP probe: an optional product-wide `/mcp` endpoint with the workspace chosen at consent (and, with `APP_SECRET`,
  a current-membership check), `name` to register a resource with a readable name, and `machine` to request, approve
  and use a workspace machine client. `setup.mjs --product` makes a shared-workspace probe client.

## 2026-11-26.1

Migration: `0028_agent_grant_labels.sql` (grant labels, where each grant was approved, the revocation reason).

- **Choosing permissions.** The agent consent page lists each permission with a checkbox, all ticked; the person can
  untick any. The grant, the token response's `scope` and every access token carry only what was approved, and
  refresh can still only narrow it. Device-code approvals work the same way.
- **Telling connections apart.** Account › Agents shows where each connection was approved (browser, system and
  place) and lets the person name it (`POST /v1/account/agents/label`, shown only to them).
- **Replacing a connection.** When a person approves an agent that already has a live connection to the same
  resource, the consent page offers to replace it (the default) or keep both. Permissions the old connection had are
  offered again, marked "Already allowed". Replacing ends the old grant in the same transaction and sends the app a
  revocation event (reason `agent_replaced`). A device-code approval never replaces or inherits anything: anyone can
  start one with a public agent's id.
- The signed-out account page no longer points customers at the administrators' sign-in.
- Server-rendered checkboxes include Fire's tick mark, since those pages load no Fire JavaScript.
- MCP probe: `check --flow loopback` signs in the way a desktop agent does, through a one-time listener on
  `127.0.0.1`; the invitation check expects `201`.

## 2026-11-26

No migration.

- Every page that says to sign in or start again now links to it ([next steps](docs/PROTOCOL.md#next-steps-on-pages-that-stop)).
  A sign-in that stops (an expired session on the join, consent or second-factor step; an app that asked for a fresh
  or recent sign-in, or for another person) offers **Sign in again**, back to the same app's sign-in page, in the
  browser that started it. Elsewhere the page links to the app's `initiate_login_uri`, or, with no app in view
  (`/error`, `/signed-out`, the signed-out account page, the administrators' `/login`), to the realm's apps that have
  one. Before, these pages said "Go back to the app and start again." with no link.
- An app's email link is `/login?request_id=…#token=…`: an expired or used link shows the app's sign-in form again,
  one step from a new link. Before, the page kept only a Sign in button that failed again.
- A refused consent, second-factor or set-password form answers a page in the browser, not JSON.
- A wrong or expired device code leads back to the code form. The hosted workspace choice with nothing to choose says
  "Back to {app}" instead of "Not now".
- Set `initiate_login_uri` on every app people sign in to: without it Imprim has no app address to offer. A failed
  lookup of the apps leaves a page as it was.

## 2026-11-24.2

No migration.

- Fire v0.12.4. A person's reduced-motion setting now wins over a brand's motion dial: a brand saved with slow motion
  no longer brings transitions back for someone who asked the system for less motion. On the Branding page, the
  Tweaks panel's motion control has no visible effect for an administrator with reduced motion on; the saved dial
  still applies to everyone else.
- `docs/fire`: CLASSES from the tag.

## 2026-11-24.1

No migration.

- The account area shows an administrator the admin pages only when their session can open them: an administrator
  sign-in and a second factor, both within the hour. Before that, the menu offers one "Open admin console" entry,
  which goes through the sign-in or second-factor step. `GET /v1/me` reports `admin_ready`, from the same check the
  console enforces.

## 2026-11-24

No migration.

- Fire v0.12.3. A classic script now ends every page's `<head>`, after every stylesheet, so Chromium no longer paints
  buttons link blue for a moment when you move between pages: server pages end with `/imprim/head.js`, and the console
  puts Fire's `boot.js` after its stylesheet and the brand's `theme.css`.
- `docs/fire`: AGENT-RULES, GUIDE, WRITING, CLASSES and VOCABULARY from the tag.

## 2026-11-20.6

No migration.

- Fire v0.12.1. Its styles and behaviour are those of 0.10.2. The rules, guide and class reference in `docs/fire` are
  updated: templates are references to read, never starters, and a component Fire lacks is built to Fire's standard
  and proposed internally in `docs/fire/REQUESTS.md`, never publicly.

## 2026-11-20.5

No migration.

- Fire v0.10.2. Its lint and review now refuse a field inside a settings row and a text field wider than a form;
  Imprim already passed both. The rules, guide and class reference in `docs/fire` are updated.

## 2026-11-20.4

No migration. Client 0.11.0.

- `startLogin({ profile: true })` asks for the `profile` scope, so the ID token carries `name` when one is set.
- `POST /v1/workspaces/{id}/close` takes `release_own_hold: true` (client `closeWorkspace(id, { releaseOwnHold: true })`):
  the calling app's own hold stops blocking and is deleted in the same write, only if the close commits. Other apps'
  holds still block, and a refused close leaves the hold in place.

## 2026-11-20.3

No migration.

- Layout: a value you type (Profile name, language and email; passkey name; admin merge, workspace name, products and
  invitation) is now a field with its button beside the input, in a form that stops at a readable width. Before, the
  input sat inside a settings row, stretched across the card and left the button aligned with the description.

## 2026-11-20.2

No migration.

- Confidential apps can read an admitted person's current profile with `GET /v1/users?sub=<sub>` or
  `user(sub)` in `imprim-client` 0.10.0 after receiving a value-free `user-updated` event.

## 2026-11-20.1

No migration.

- `POST /v1/workspaces/{id}/products` treats an omitted `add` or `remove` as an empty list, and client 0.9.1 sends
  both. Before, `setWorkspaceProducts(id, { add, actorToken })` without `remove` failed with `400 invalid_request`.
- Docs: the README, integration guide, roadmap and architecture describe sign-up approval, joining an existing
  workspace and the realm-admin close.

## 2026-11-20

Migration `0027`.

- `POST /v1/workspaces/joinable` and client 0.9.0 let an app show workspace owners where they can
  [add the app's product](docs/WORKSPACES.md#adding-a-product-to-an-existing-workspace).
- An app with workspace administration enabled can close a workspace on behalf of a realm admin by confirming
  its current name. Client 0.9.0 accepts `confirm` in `closeWorkspace`.
- Shared apps can enable `join_workspaces` to let a team workspace owner add the app's product during
  [hosted sign-in](docs/WORKSPACES.md#adding-a-product-to-an-existing-workspace).

## 2026-11-19.3

No migration.

- Workspace reads (`GET /v1/workspaces/{id}`, `GET /v1/memberships`, create responses) include `created_via`:
  `"signup"` for a self-serve sign-up workspace, otherwise `null`. Client 0.8.3 adds the type.

## 2026-11-19.2

Migrations `0025` and `0026`.

- Optional [self-serve sign-up](docs/SIGNUP.md) lets a person prove their email on Imprim's hosted pages and
  create a team workspace they own. Each participating app receives the usual workspace membership event.
- Realms can require administrator approval after email verification. The Sign-up requests console records approvals,
  declines and expired requests. The realm's immediate sign-up mode is `open`.

## 2026-11-19.1

No migration.

- Fire v0.10.1: its fieldset reset and `focusQuiet` replace Imprim's two stopgaps; its agent rules and class
  reference are in `docs/fire`.
- Every account and admin screen follows one Fire page template ([Interface](docs/WEB.md#layout)): one compact page
  head, lists as a table with row actions, forms in one column, detail screens as stacked cards.
- Fixed: the page title no longer shows a focus ring after navigating; callouts carry their icon; a screen that shows
  a code block no longer stops updating after an action (Fire's code block rewrites its text, so the block is
  re-created when the value changes).
- `fire review` gates the app: every screen at 1440 and 375, light and dark, with Fire's structural and composition
  rules, in `npm --prefix apps/web run check`.

## 2026-11-19

No migration.

- Pinned Fire 0.9.1 from its public repository, shipping its LICENSE and NOTICE; filed the fieldset reset with Fire.
- Built the account area and admin console as a Lit app using `GET /v1/me`, `GET /v1/i18n/<locale>.json`, `/v1/account/*` and `/admin/api/*` JSON APIs.
- Kept the account sign-in message on signed-out `/account`.
- Added a build step and the `ASSETS` binding for deploys ([Deploying](docs/DEPLOY.md)).
- Translated Fire interface labels and checked icons.

## 2026-11-18

Migration `0024`.

- Added opt-in [shared and personal workspaces](docs/WORKSPACES.md), with base roles, invitations in five languages
  and signed workspace events. Client `0.8.0` adds the workspace API and event verification.
- Limited each app to managing its own product through the app API.
- Made resource registration idempotent: the same app registering a resource to the same workspace gets `200` with no change.
- Let an app with `workspace_admin` invite an owner, revoke invitations and close a team workspace with no members
  when the workspace uses its product.
- Client `0.8.1` lets `handleCallback` return the verified ID token for `actor_token`.
- Client `0.8.2` refuses redirects on every request with `redirect: 'manual'`; `0.8.1` used `redirect: 'error'` for
  workspace calls, which Cloudflare Workers reject.
- Made `apps/server/wrangler.jsonc` a template with placeholder hosts and ids. Keep deployment values in the ignored
  `wrangler.local.jsonc` and pass `--config wrangler.local.jsonc` to every `wrangler` command ([Deploying](docs/DEPLOY.md)).
- Changed tests and examples to use `example.com` hosts.
- A test that revoking one of an agent's two grants leaves the other working, and that the event names only the
  revoked grant.
- [Integrating](docs/INTEGRATE.md): why a missed revocation is still safe, how an app catches up with the grants API,
  and how agents choose scopes (Claude Code pins them with `oauth.scopes`).
- Claude Code was verified live against a production MCP server: read-only consent, refresh, and revocation delivered
  to the app in 7 seconds.

## 2026-11-17

Migrations `0020`–`0023`.

- **Agents at scale:**
  - token budgets that suit hosted agents behind shared addresses (`AGENT_LIMITER`, a budget per grant, and a
    per-app `agent_token_rate`);
  - paging and a `sub` filter on the grants API;
  - `agent_assurance` on tokens, introspection and the grant list;
  - registrations kept while a grant is live;
  - client `0.7.0` with `listGrants`, `revokeGrant` and `introspect`.
- **Languages:** pages and emails in English, Spanish, French, German and Portuguese (Brazil), and a branded HTML
  part, light and dark, beside the plain text of every email.
- **OpenID conformance:**
  - classic OpenID Connect per app, `id_token_hint`, `POST /authorize`, `client_secret_post`, UserInfo body tokens
    and RS256 ID tokens per app;
  - the fixes the suite found;
  - no failures in the Basic, Config, RP-Initiated Logout and Back-Channel Logout profiles
    ([OpenID certification](docs/CERTIFICATION.md)).

## 2026-11-15

Migrations up to `0019`.

- The security pass, with client `0.3.0` ([Security pass](docs/SECURITY_PASS.md)).
- Realms: many brands, one deployment.
- Passwords, two-factor and step-up, the account pages and passkeys.
- The provider registry.
- Machines: service clients, introspection, revocation, DPoP and token exchange.
- User lifecycle events.
- Branding as a Fire look, and every page rebuilt with the Fire design system.
