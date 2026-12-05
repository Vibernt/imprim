# Security

Identity crosses browser, app, provider, email and agent boundaries. A valid identity subject is not an app role. An agent grant names a person, app resource and scopes; it is not an app API token. App developers must check current workspace membership and role on every resource request. See [Protocol](PROTOCOL.md) for exact requests and errors.

## Threats and controls

| Threat | Implemented control |
|---|---|
| Redirect or client substitution | App callbacks and logout returns must match registered strings exactly. HTTPS is required except exact development loopback. Agent redirects permit HTTPS or HTTP loopback; only the loopback port can vary at authorization. |
| Intercepted authorization code | S256 PKCE is mandatory, except for a confidential app an operator switches to classic OpenID Connect, which then relies on its client secret, `state` and, if it sends one, the nonce, as OpenID Connect Core does. Such an app cannot drop half of PKCE: a code issued with a challenge needs the verifier, and one issued without refuses it. Public clients and agents always use PKCE. App and agent codes live 60 seconds, snapshot authorization-time claims (`0036`), and are atomically single-use. Known human code replay is audited. |
| Second-factor & passkey abuse | TOTP codes reject replay within their 30-second step window; recovery-code attempts share the MFA rate limit; trusted-browser records are scoped per `(device, client_id)` (`0036`) and ignored under `max_age`, MFA `acr_values`, or `agent_consent_mfa`; passkeys require `uv=1`, check sign-counter regression, and reject duplicate credential IDs and unsupported COSE algorithms; realm admins performing app-delegated workspace mutations require a live second factor (`403 mfa_required`). |
| Login response injection | App login uses browser-bound state and nonce; authorization responses carry `iss`. The client verifies issuer, signature, audience, `azp`, nonce and time. |
| Upstream provider confusion | Upstream state is hashed, provider-scoped, single-use and browser-bound, with PKCE. Google requires a signed RS256 ID token, exact audience, nonce, verified email and, when configured, signed `hd`. Registry providers (Microsoft, Apple, any OIDC issuer) require RS256 or ES256 from the provider's JWKS, the configured issuer (Microsoft: the token's tenant, which a pinned tenant must match), exact audience and nonce. |
| Stolen identity cookie or CSRF | Secure host-only `__Host-` cookies, HttpOnly session, SameSite=Lax, 30-day expiry. Session mutations require exact Origin and matching cookie/submitted CSRF token. Session and CSRF values are hash-stored. A successful fresh sign-in that continues the same person's session invalidates both old values and retains the `sid` for app logout. The fresh sign-in supplies its own authentication and administrator scope. |
| Magic link prefetch or reuse | Token travels in the URL fragment and in same-origin POST bodies. Inspection does not spend it. Verification checks the realm's browser policy, expiry, admission and atomic single use. Only the token hash is stored. |
| Signing-key disclosure or substitution | AES-256-GCM sealed private ES256 and RS256 JWKs with kid-bound authenticated data. JWKS publishes public keys only. When no unretired key opens under `SEALING_KEY` (or `SEALING_KEY_PREVIOUS`), an `OperationError` fails closed (`503 key_unavailable`) without auto-retiring keys; only a single damaged row (when another key opens) or structural row corruption retires that corrupt row. Hints are verified with their key's own algorithm (ES256/P-256 or RS256/RSA 2048); a header naming another algorithm, `none` or HMAC is refused, and token-supplied key URLs are ignored. |
| Hostile branding or logo | Branding is data only: a Fire look from fixed value sets, plain-text name and copy, `https://` links and uploaded asset ids. No CSS, HTML or script; values outside the sets are refused, and text is escaped. SVG uploads outside an element and attribute allowlist are refused; assets are realm-scoped and served sandboxed with `nosniff`. |
| Malicious HTML or agent name | Escaped page text, strict CSP, same-origin forms, no inline script or style, frame denial. Turnstile script/frame origin is allowed only on the configured sign-in page. |
| Email request abuse | Workers per-IP rate bindings, D1 per-email/IP budget, Turnstile validation and accepted-token replay record. Public magic request response is neutral. |
| Metadata SSRF and stale policy | HTTPS-only client ID documents, public A/AAAA DNS checks, bounded body/deadline, no redirects or stale cache, and app-policy rereads. Deployed Workers public-network egress still needs qualification. |
| Refresh theft/replay | Agent refresh hashes rotate atomically. Correctly bound reuse revokes the entire grant, except one retry within 10 seconds of a lost response, which leaves the lost replacement as a reuse trap. Wrong client/resource cannot spend another grant. A replayed code revokes what it issued. |
| Claimed agent identity | A client ID string authenticates nothing, and neither does the allowlist. Device and loopback consents label the host "claimed, not verified" and warn about remote phishing (RFC 8628 §5.4). The device grant must be declared. Agents that publish keys are authenticated with `private_key_jwt` on every token request. |
| Cross-app admission | Admission is per (user, client). An account created through one app is not admitted to an invited app. Domain admission needs mailbox proof (email link, or Google `hd`); GitHub never auto-links by email. |
| Administrator sign-in | The realm roster gives `realm` administrators ordinary app access under each app's rules. `platform` administrators can change every realm's roster and manage signing keys, so their roster addresses stay out of app sign-in, admission and self-serve sign-up in the realms that list them. Console access still requires a scoped administrator email-link session and a fresh second factor. |
| Shared egress denial | Discovery and JWKS are unlimited and memoised; `/token`, `/userinfo` and `/v1/invitations` are limited per authenticated client. Address budgets key on the IPv6 /64. |
| Cross-workspace token use | One canonical registered resource per grant; JWT `aud` is exact. The app verifies that audience and local membership on each request. |
| Silent remote logout | Human logout requires confirmation and CSRF POST. Agent revocation uses a distinct signed queue event with stable `jti`; the app deduplicates it. |

Requests and response bodies are bounded, and duplicate query/form parameters are rejected. Missing rate bindings, malformed secrets and failed metadata dependencies fail explicitly. No alternate provider or registration path is selected on failure. A configured Turnstile siteverify outage has one explicit degraded mode: audited email links for existing active users only, under tighter limits. Invalid challenges and rejected secrets still fail. With both keys absent, email sign-in has no Turnstile check; production rollout must configure and test it.

No network call occurs inside a D1 transaction. Revocation, audit and any outbox record are one batch, so queue failure cannot restore a revoked grant. Queue delivery is at least once with exponential backoff (`0037`); the app must verify the signed event and persist `jti` before acknowledging it. `imprim-client` (`0.13.0`) provides `verifyBackchannel` plus per-kind handlers (`handleBackchannelLogout`, `handleAgentRevocation`, `handleUserEvent`, `handleWorkspaceEvent`); on Cloudflare Workers, `imprim-worker` (`0.2.0`) wraps these with atomic `jti` deduplication and rejects duplicate auth cookies by default (`400 duplicate_cookie`).

Content Security Policy allows Turnstile's origin only on the sign-in page that renders the widget. Every other
server-rendered page has `script-src 'self'`, `style-src 'self'`, `img-src 'self' data:` and `frame-src 'none'`. Pages
that handle credentials load no Fire JavaScript. The Lit account and admin shell (`apps/server/src/web/serve.mjs`) sends
`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self';
object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. Every Worker response, including error
responses, carries `Strict-Transport-Security`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`.
Fire's static files are served with `nosniff` and `Cross-Origin-Resource-Policy: same-origin`, and its SVGs with a
sandboxing CSP (`apps/server/public/_headers`).

## Email links in any browser

With the default `email_links: "any_browser"`, whoever holds the unused link within 15 minutes can sign in as that address.
A forwarded or leaked email is enough to satisfy the email sign-in step. Current account and app admission rules,
any required second factor, and the realm, expiry, Origin and single-use checks still apply. Administrator sign-in,
agent and device requests, email-change confirmation, upstream OAuth states and passkey challenges keep their
browser binding.

The page shows the app and email address before the person confirms. Only the confirming browser gets the session.
The original authorization request cannot issue a code once moved. The app starts a fresh browser-bound request.
Set `email_links: "same_browser"` if you need a link to work only in the browser that asked for it.

## Logs and reporting

Worker errors log structured type/path/code without tokens. Audit records include sign-in, code replay, mail delivery failure, degraded Turnstile, unreadable keys and agent grant activity. Audit has append-only D1 triggers. Wrangler disables invocation logs because OAuth callbacks carry query credentials. Operators should inspect actual Cloudflare log settings and retention before deployment. Do not include tokens, raw email links, client secrets or provider credentials in an issue.

The `sign_in` audit row for a moved email link records `email_link_other_browser: true`. It contains no link or address.

Sign-in refusals use a masked email and a SHA-256 digest of the normalized address. Email-link requests use
neutral copy so a typed address does not reveal roster membership, account status or whether Imprim sent a link.
Rate-limit and Turnstile failures do not create refusal audit rows. [Monitoring and logs](OPERATIONS.md#monitoring-and-logs)

Report a suspected vulnerability privately through GitHub's private vulnerability reporting on the repository (see [SECURITY.md](https://github.com/Vibernt/imprim/blob/main/SECURITY.md)), never in a public issue. Include affected route, time, expected and observed behavior, and redacted request IDs or audit events.

## Not yet verified live

This repository does not record which commit a deployment runs or which clients are registered there; check the
Worker's deployments in Cloudflare before relying on a behaviour described here. On the reference deployment:

- **Migrations and static assets (`0001`–`0039`, Fire `v0.19.3`).** All migrations through `0039_cost_indexes.sql`
  (including realms, MFA/passkeys, Fire looks, languages/HTML email, shared workspaces, self-serve sign-up, client
  drafts, `any_browser` email links, code claim snapshots, per-app `trusted_devices`, outbox exponential backoff, and
  D1 indexes) have been applied cleanly on staging and production, with static Fire assets and the Lit account/admin
  shell served under strict CSP, `nosniff`, and `Cross-Origin-Resource-Policy: same-origin`.
- **OpenID conformance (`2026-11-17`).** Basic OP, Config OP, RP-Initiated Logout OP, and Back-Channel Logout OP
  passed on staging with zero failures ([OpenID certification](CERTIFICATION.md)); formal self-certification submission
  remains.
- **Agents, workspaces and machine clients (`2026-11-17` & `2026-11-26`).** Claude Code connected to a live MCP
  server in production through consent, 60-second refresh, and back-channel revocation (7 seconds). On staging, the
  [MCP probe](https://github.com/Vibernt/imprim/tree/main/examples/mcp-probe) passed end-to-end live browser checks for
  device flow (24 checks), RFC 8252 loopback sign-in, product-wide `/mcp` workspace choice (31 checks), readable
  resource names (8 checks), and workspace machine clients with `private_key_jwt` (14 checks).
- **Inline email logos (`2026-11-30.2`).** A live send via Cloudflare Email Sending confirmed that inline PNG logos
  passed as raw bytes arrive as a valid base64 `Content-ID` part and render, whereas passing a base64 string caused
  broken images. Full cross-client inbox rendering across Gmail, Outlook and Apple Mail (light and dark mode) still
  needs manual review per release.

Node tests (plus the `apps/web` Playwright suite and `imprim-worker` `workerd` tests) use real SQLite and controlled
provider, mail, rate and queue responses. They do not prove:

- native Safari, Chrome and Firefox signed-in cookie flows (including `any_browser` cross-browser email links, JS-off
  `POST /login`, passkey-only `/mfa`, Branding Tweaks/glass/unsaved-guard, and multi-app sign-out after session
  continuation);
- real Gmail, Outlook and iCloud delivery, and how those clients show the HTML part, its inline logo and dark mode;
- the Spanish, French, German and Portuguese translations, which await native review;
- GitHub, Google, Microsoft and Apple credential acceptance with real apps and tenants;
- Cloudflare rate-limit behaviour, deployed D1 contention under high load, or Workers Static Assets edge caching;
- Worker egress and the DNS-rebinding boundary for metadata and `jwks_uri` fetches;
- Have I Been Pwned range calls from Workers egress;
- passkey ceremonies with platform and roaming authenticators, and authenticator apps reading the built-in QR code;
- DPoP proofs from real third-party agents (such as Cursor and Codex);
- Queue receipt, retry and deduplication by every real consuming app, and realm-admin `403 mfa_required` handling in
  operator consoles;
- `/token` regional latency and a re-run of the OpenID conformance suite against post-`0036` releases.

See [Control plane](CONTROL_PLANE.md) for delivery and [Operations](OPERATIONS.md#release-gates) for release gates.
