# Configuration

`apps/server/wrangler.jsonc` declares the Worker. Its top level is a neutral template for `wrangler dev`, with a
placeholder D1 id, `workers_dev: false` and `preview_urls: false`. Real deployments are environments (`staging`,
`production`) with their own database, queues, rate-limit namespaces and custom-domain routes. Brands, provider
credentials and admins are not in Wrangler: they live in D1 as [realms](REALMS.md). See [Deploying](DEPLOY.md) for
setup and [Operations](OPERATIONS.md) for running it. Nothing below is a browser secret unless marked public.

## Worker bindings and values

| Name | Kind | Notes |
|---|---|---|
| `DB` | D1 | All state, migrations `0001`–`0039` in `apps/server/migrations`. |
| `EMAIL` | Cloudflare `send_email` binding | Sign-in links and security notices. Each realm's sender domain must be enabled for Email sending. |
| `AUTH_LIMITER` | Rate limit, 20 per 60 seconds | Sign-in routes, per address (IPv6 /64). A missing binding fails the request. |
| `API_LIMITER` | Rate limit, 120 per 60 seconds | Other routes per address; `/token`, `/userinfo` and `/v1/invitations` per authenticated client; refused agent token requests per address. Missing fails. |
| `AGENT_LIMITER` | Rate limit, 1,200 per 60 seconds | Agent requests to `/token`, per address: hosted agents share their provider's addresses. Missing fails. |
| `AGENT_GRANT_LIMITER` | Rate limit, 60 per 60 seconds | Agent token requests per grant (zero D1 writes). Missing fails. |
| `AGENT_CLIENT_LIMITER` | Rate limit, 3,000 per 60 seconds | Default per-agent-at-app token budget (zero D1 writes; custom `agent_token_rate` uses a bounded in-isolate window). Missing fails. |
| `LOGOUT_QUEUE` | Queue producer | Back-channel logout, agent revocation, user events and workspace events. |
| Queue consumer | Same queue, batches of 10, 5 retries, then a dead-letter queue | Each environment names its own queue and dead-letter queue. |
| Cron | `* * * * *` | Delivery, key rotation per realm, expiry and retention ([Operations](OPERATIONS.md#retention-and-the-scheduled-handler)). |
| Static assets | `"assets": { "directory": "public", "binding": "ASSETS", "html_handling": "none", "run_worker_first": ["/ui", "/ui/*", "!/ui/static/*"] }` | Serves the [Fire](fire/README.md) design system at `/fire/*`, Imprim browser modules at `/imprim/*`, and the built Lit app at `/ui/*` (with hashed `/ui/static/*` served directly and `/ui/index.html` rewritten by the Worker through `ASSETS`). Headers come from `public/_headers`. |
| Routes | One `{ "pattern": "<host>", "custom_domain": true }` per realm host, per environment | An unknown host gets `404 unknown_realm`. |
| `compatibility_flags` | `global_fetch_strictly_public` | Back-channel deliveries and metadata fetches go over the public internet. |
| Observability | On; invocation logs off | Invocation logs would record OAuth callback query credentials. Application logs are structured and redacted. |
| `SEALING_KEY` | Secret, 64 hex characters | Seals every realm's signing keys and TOTP secrets. Set before first use and back up separately. Optional `SEALING_KEY_PREVIOUS` provides read fallback during offline key rotation ([Operations](OPERATIONS.md#keys-and-rotation)). |
| Realm secrets and vars | Secrets (or public vars) | Whatever names a realm's config references as `{"env":"NAME"}`. The `default` realm created by migration `0009` reads `EMAIL_FROM`, `TURNSTILE_SITE_KEY` (public), `TURNSTILE_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. |

Turnstile: both keys absent turns the challenge off (for development); one without the other fails with
`turnstile_config`. Provider credentials are needed only for apps that enable that provider. Provider callbacks are
listed in [Operations](OPERATIONS.md#provider-apps-per-realm).

## Three kinds of sign-in screen

| Screen | Who and where | Brand and Fire reference | Managed in |
|---|---|---|---|
| Console | Platform and realm administrators at `/admin/login` | Built-in dark Imprim look, split Fire `auth` | The realm's admin roster controls entry. It shows the realm's mark, or its dark logo, or its initial in dots, with the realm's name and host. Nothing else of the realm's brand applies. |
| Realm | Anyone without an app in view. `/login`, `/signed-out`, signed-out `/account` and pages that stop without an app | Realm brand and app list, Fire `auth-centered`. No email form. | **Branding** in the console. **Realms** for realm settings, available to platform administrators. |
| App | App users at `/authorize`, `/login?request_id=…` and the steps that follow | App brand over the realm's, Fire `auth-centered` | **Clients** → the app for its name, sign-in methods, who may sign up and brand overrides. Unset brand settings inherit from the realm. |

An unnamed app uses the realm's name if it is the only app there. In a realm with several apps, an unnamed app uses its client ID.

## App client settings (`clients`)

A realm admin creates and edits clients in the console or with `POST /admin/api/clients`
([Control plane](CONTROL_PLANE.md)). `scripts/seed-client.mjs` turns a JSON file into reviewed insert SQL offline
and never writes D1. JSON columns are shown decoded.

| Setting | Default | Notes |
|---|---|---|
| `id` | Required, unique | Stable client id; cannot change. |
| `secret_hash` | Generated | The console generates the secret, shows it once and stores its SHA-256. The seed script needs a hash or explicit `null` (a public PKCE client). |
| `redirect_uris` | Required, nonempty | Exact HTTPS callback URLs. |
| `post_logout_uris` | `[]` | Exact return URLs after sign-out. |
| `backchannel_uri` | Required on activation | HTTPS receiver for `logout_token`, `revocation_token`, `event_token` and `workspace_token` POSTs. Draft clients (stored in `client_drafts` before activation) can be created before setting it. |
| `signup_policy` | `invited` | `invited` or `open`. |
| `allowed_domains` | `[]` | Exact email domains admitted under `invited`, with mailbox proof. |
| `sign_in_methods` | `["email"]` (the column default); the seed script requires an explicit list | Ordered, distinct: `email`, `password`, `passkey`, `github`, `google`, or a provider id from the realm's config such as `microsoft`. |
| `google_hosted_domains` | `[]` | Signed Google `hd` values this app accepts. |
| `workspaces` | `app` | `app` (app owns memberships) or `shared` (Imprim manages shared workspaces, memberships and workspace events; requires `product`). |
| `product` | `null` | Product identifier (`2`–`40` lowercase letters, digits or dashes starting with a letter); required when `workspaces` is `shared`. |
| `personal_workspaces` | `off` | `on` creates a personal workspace for each user signing in to this shared app. Requires `workspaces: shared`. |
| `workspace_admin` | `off` | `on` lets a realm admin manage workspaces through this app's workspace API (requires a live second factor on the realm admin's session; otherwise returns `403 mfa_required`). Requires `workspaces: shared`. |
| `self_signup` | `off` | `on` enables hosted self-serve team workspace sign-up for this app. Requires `workspaces: shared`, a `product` and email sign-in. |
| `join_workspaces` | `off` | Set to `on` to let team workspace owners add this app's product during hosted sign-in. Requires `workspaces: shared` and a `product`. |
| `initiate_login_uri` | `null` | Exact HTTPS entry URL on a registered `redirect_uris` origin; used for approval emails, workspace invitations and next-step links on pages that stop. |
| `listed` | `1` (`true`) | Whether this app is listed on realm entry pages and in the account Apps view (`1` or `0`; boolean in the admin API). |
| `mfa` | `off` | `off`, `optional` (required once the person has a factor) or `required`. |
| `mfa_trusted_device_days` | `0` | 0 to 90 days a browser may skip this app's second factor; 0 means never. |
| `agent_consent_mfa` | `off` | `required` asks for a second factor within 15 minutes before approving an agent. |
| `branding` | `{}` | Name, Fire `look`, copy, links and logo asset ids over the realm's ([Branding](BRANDING.md)). |
| `dev` | `0` | `1` allows exact HTTP loopback redirects. |
| `agent_access` | `off` | `on` enables agent grants after resource and scope review. Turning it off revokes every live grant. |
| `agent_registration_methods` | `["metadata_document"]` | Add `dynamic` to allow RFC 7591 registration. |
| `agent_allowlist` | `[]` | Optional client ID URLs or hosts. It narrows; it does not authenticate. |
| `agent_scope_catalogue` | `{}` | Scope descriptions; required when agent access is on. |
| `agent_resource_prefixes` | `[]` | Canonical HTTPS resource ownership; required when agent access is on. |
| `agent_workspace_resources` | `[]` | Up to five distinct, exact canonical resource URLs under this app's prefixes. Requires `workspaces: shared`, a `product` and `agent_access: on`. A URL reserved here cannot be registered to an individual workspace. |
| `agent_max_grant_days` | `90` | Caps consent in whole days. |
| `agent_dpop` | `optional` | `required` refuses agent tokens that are not DPoP-bound. |
| `token_exchange_from` | `{}` | Other client ids that may exchange tokens into this app, each with the scopes it may obtain. |
| `user_events` | `off` | `on` sends signed user lifecycle events to `backchannel_uri`. |
| `classic_oidc` | `off` | `on` lets a confidential app leave out PKCE and the nonce and ignores its `claims` requests, for OpenID Connect libraries written before OAuth 2.1 ([Protocol](PROTOCOL.md#authorization)). Refused for public clients. |
| `id_token_signed_response_alg` | `ES256` | `RS256` signs this app's ID tokens and logout tokens with the realm's RSA ring, for libraries that need it. `imprim-client` verifies ES256 only. |
| `agent_token_rate` | `3000` | Agent token requests a minute for each agent (ChatGPT, Claude…) across everyone using it at this app, 10 to 100000. Each grant also has 60 a minute. |
| `version` | `0` | Incremented on every edit; an edit must send the current version. |

The seed script accepts every setting in this table except `version`, with the console's rules. It never overwrites
an existing client. Rotating a secret (console or `rotate-secret`) invalidates the old one
at once; there is no overlap, so switch the app's secret in the same window.

### Self-serve sign-up

Realm `signup` is `off` by default. Set it to `approval` to hold verified requests for administrators or `open`
to create workspaces immediately after email verification. Both enabled modes require realm `"workspaces": "on"`.
In the app editor or seed configuration, set `self_signup` to `on` for a shared app with a product and email sign-in.
Set `initiate_login_uri` to the app's sign-in entry point for approval emails. See [Self-serve sign-up](SIGNUP.md).
The same URL is the next step on Imprim's pages that stop or end: an error page, `/signed-out`, the signed-out account page and
the realm entry page at `/login` link to it ([next steps](PROTOCOL.md#next-steps-on-pages-that-stop)). Without it, those
pages cannot send people back to the app.

## Runtime limits

D1 `rate_limits` holds email, address, degraded-Turnstile and agent-action budgets. They are code constants, not
Wrangler vars ([Architecture](ARCHITECTURE.md#limits-challenge-and-records)). Agent metadata documents are cached in
D1 (`agent_metadata_cache`).
