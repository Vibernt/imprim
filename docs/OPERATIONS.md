# Operations

How to run an Imprim deployment day to day: keys, retention, delivery, monitoring, backups, provider apps, release
gates and incidents. [Deploying](DEPLOY.md) covers first setup and upgrades; [Configuration](CONFIGURATION.md) lists
every binding and setting.

## Local checks

Use Node 22.13 or later (the tests use `node:sqlite`). Run `npm ci` first so `pretest` and `precheck` can bundle the
pinned `fire-design` package from `node_modules/fire-design`.

```bash
npm ci
```

```bash
npm run test:quiet
```

```bash
npm run check
```

The suite runs the Worker's request handler against real in-memory SQLite behind a D1-shaped harness, with fake
email, rate-limit, queue and provider responses (including locally signed Google ID tokens and fake JWKS
endpoints), alongside the `imprim-client`, `imprim-worker` (including real `workerd`) and `examples/mcp-probe`
suites. It opens no listener and sends no email. `check` validates ESM syntax, zero runtime dependencies or
imports, translation catalogues and the 256-key SPA bundle (`scripts/i18n.mjs`, `apps/server/src/i18n/web-keys.mjs`),
and—when `apps/web/node_modules` is installed—the `imprim-web` typecheck and Fire markup/copy lint (`--copy`). Passing
both does not prove native browser cookie behaviour, real mail delivery, Cloudflare rate limits, Worker egress, Queue
delivery or OpenID conformance: those are [release gates](#release-gates).

## Admin console

On phones, Clients, Users, Workspaces and Sign-ups are in the tab bar. More opens the other destinations available
to your role. Sign-up requests awaiting a decision are counted in the sidebar. Registering a client opens its draft
in the editor. Set its HTTPS back-channel URL and activate it to enable sign-in and receive the client secret.
Audit can filter by event, UTC date range, actor and target. [Control plane](CONTROL_PLANE.md)

## Operator commands

`scripts/operator.mjs` generates SQL offline. Confirm the database and realm, review each output file, then apply
it as one D1 batch with `wrangler d1 execute <db> --remote --file out.sql`. Each operation must affect one row
or the batch fails, including its audit write. Successful operations use actor `operator-cli` and audit detail
`source: "operator-cli"`.

```bash
node scripts/operator.mjs invite acme notes person@example.com > out.sql
node scripts/operator.mjs uninvite acme notes person@example.com > out.sql
node scripts/operator.mjs admins add acme ops@example.com realm > out.sql
node scripts/operator.mjs admins add acme platform@example.com platform > out.sql
node scripts/operator.mjs admins remove acme ops@example.com > out.sql
node scripts/operator.mjs client signup-policy acme notes invited --version 12 > out.sql
```

`invite` creates or renews a 30-day app invitation. `uninvite` removes it. The audit events are
`invitation_registered` and `invitation_revoked`. Both set `target` to `client_id` and record `source: "operator-cli"`.
An invitation does not grant access by itself, and removing it
does not remove an existing admission. Client policies are `open` and `invited`. Domain rules are set through
`allowed_domains` on the app.

For `client signup-policy`, read the current version with the rest of the policy you intend to change.

```sql
SELECT signup_policy, version FROM clients WHERE realm_id='acme' AND id='notes';
```

Pass the reviewed non-negative integer as `--version <n>`. A stale version fails the assertion. A successful
update increments the version and records `admin_client_update` with `signup_policy` in the changed fields.

`admins add` sets or changes a role and records `admin_roster_set`. `admins remove` records `admin_roster_remove`.
Before adding a platform administrator, both `scripts/operator.mjs` and `scripts/realm.mjs` assert that the
address has no app admission or workspace membership in that realm. If you intend to bar an existing app user,
add `--allow-app-user` after `platform` or after the `realm.json` argument. Both commands write a warning to
stderr and include it in the SQL.

## Keys and rotation

Each realm has two rings of signing keys: ES256 (P-256), which signs everything by default, and RS256 (RSA 2048), which
signs the ID and logout tokens of apps that choose it. Both rotate on the same schedule and share one JWKS. Private JWKs are sealed with AES-256-GCM under
`SEALING_KEY`, with a fresh IV and the `kid` as authenticated data. JWKS publishes public keys only.

- **Scheduled rotation.** The every-minute handler publishes a successor one hour before the current key's 90-day
  activation boundary. The old key stays in JWKS for 24 hours after the successor starts signing. Never delete
  published keys during a deploy.
- **Caching.** JWKS is served with a five-minute HTTP max-age and memoised per isolate for one minute. Discovery
  and JWKS have no per-address rate limit. `imprim-client` 0.3.0 and later refetch JWKS after 10 minutes, refresh
  once on an unknown `kid`, and keep verifying with keys up to 24 hours old only while the issuer is unreachable.
- **Rotate now.** A platform admin can rotate from the console (Keys) or `POST /admin/api/keys/rotate`. The new key
  is public at once and signs one hour later. A second rotation is refused while one is pending.
- **Emergency revocation.** `POST /admin/api/keys/<kid>/revoke` removes a key from JWKS at once and creates a
  replacement that signs immediately. Tokens it signed stop verifying as apps refetch: within about 10 minutes for
  client 0.3.0, sooner for an app that meets the replacement's unknown `kid`. Use it only for a compromised key.
- **Unreadable keys.** On an AES-GCM decryption failure (`OperationError`), Imprim checks whether any other unretired
  signing key opens under `SEALING_KEY` (or `SEALING_KEY_PREVIOUS`). If none open, the failure is indistinguishable
  from a wrong `SEALING_KEY`, so Imprim fails closed with `503 key_unavailable` without retiring any key, and audits
  and logs `oidc_key_unreadable` (rate-limited per isolate). If another key opens — proving `SEALING_KEY` is valid and
  only that one row is damaged — or on structural row corruption (a malformed envelope, non-JWK plaintext or a
  public-key mismatch), Imprim retires that damaged row, audits and logs `oidc_key_unreadable`, keeps a retired active
  key verifiable for 24 hours, and creates a new generation. A D1 error never retires a key. Treat the event as an
  [incident](#incidents).
- **`SEALING_KEY`.** 32 random bytes as 64 hex characters, one for the whole deployment. Keep an offline copy apart
  from database backups. A missing or wrong key fails closed; nothing replaces healthy keys automatically. To rotate
  `SEALING_KEY` without downtime using `scripts/reseal-secrets.mjs`:
  1. Back up D1, generate a new 32-byte hex key (`openssl rand -hex 32`), set the old key in the optional
     `SEALING_KEY_PREVIOUS` secret (read fallback on `OperationError` during unsealing), and set the new key in
     `SEALING_KEY` so newly created keys and TOTP factors seal under the new key while existing rows remain readable.
  2. Export all sealed rows from D1 outside Git:

     ```bash
     wrangler d1 execute <database> --remote --config wrangler.local.jsonc --env production --json \
       --command "SELECT kid, sealed_jwk FROM signing_keys; SELECT id, sealed_secret FROM mfa_factors;" \
       > sealed-export.json
     ```

  3. Generate reviewable reseal SQL offline. Pass keys through `OLD_SEALING_KEY` / `NEW_SEALING_KEY` (or
     `--old-key-file` / `--new-key-file`), never as command-line arguments. Pass `--skip-already-resealed` when live
     writes may already have created rows under the new key:

     ```bash
     OLD_SEALING_KEY=<old-hex> NEW_SEALING_KEY=<new-hex> \
       node scripts/reseal-secrets.mjs --input sealed-export.json --skip-already-resealed > reseal.sql
     ```

     The script unseals each row with its authenticated data (`oidc-signing-key:<kid>` for `signing_keys`,
     `totp:<id>` for `mfa_factors`), reseals with a fresh random IV, verifies round-trip decryption, and guards each
     `UPDATE` with the old ciphertext plus `admin_assertions` so a stale export aborts instead of overwriting newer
     rows.
  4. Review `reseal.sql`, then apply it as one D1 transaction (if a row changed after export, re-export and rerun):

     ```bash
     wrangler d1 execute <database> --remote --config wrangler.local.jsonc --env production --file reseal.sql
     ```

  5. Remove the temporary `sealed-export.json` and `reseal.sql` files, confirm JWKS, sign-in and TOTP verification
     succeed, then delete `SEALING_KEY_PREVIOUS`.

## Retention and the scheduled handler

The cron trigger (`* * * * *`) dispatches pending back-channel events, runs each realm's key sweep and deletes
expired state:

| What | Kept |
|---|---|
| Email links, upstream OAuth states, pending requests, codes, UserInfo tokens, sessions, invitations, rate-limit rows, passkey challenges, pending email changes, DPoP and assertion replay records | Until their own expiry |
| Expired device codes | One more day, so polling agents get `expired_token` |
| Dynamic agent registrations | 30 days after last use, but never while a grant made with them is live |
| Spent agent refresh tokens | 7 days (the reuse-detection window) |
| Revoked or expired agent grants | 30 days, still listed at `/account/agents`, then deleted with their tokens |
| Delivered outbox rows (all four outboxes) | 30 days after delivery, at most 500 rows per outbox per run |
| Expired (undelivered) outbox rows (all four outboxes) | 30 days after the 24-hour delivery window, at most 500 rows per outbox per run |
| App-session associations (`app_sessions`) | 30 days after the last token exchange, at most 500 per run |
| Machine client requests (`machine_client_requests`) | 30 days after expiry, at most 500 per run |
| Workspace invitations (`workspace_invitations`) | 30 days after expiry, revocation or acceptance, at most 500 per run |
| Decided or expired sign-up requests (`signup_requests`) | 90 days after decision (or verification), at most 500 per run |
| Seen sign-in devices (`seen_devices`) | 90 days after last seen (keeping at least the newest row per active user so returning users still get new-device alerts; all rows deleted for removed users), at most 500 per run |
| Unconfirmed authenticator enrolments | One hour |
| Audit | 400 days; the delete trigger refuses younger rows, and the sweep deletes older ones 5,000 at a time |

Export the audit log before 400 days if you need longer history: `GET /admin/api/audit/export?after=<id>` returns
NDJSON, oldest first, 1,000 rows a page, with `x-next-after` while more remain. Audit triggers stop the application
from changing rows; they do not stop an operator with DDL rights.

## Queues, outboxes and the dead-letter queue

Back-channel logout, agent revocation, user events and workspace events are written to durable outboxes
(`logout_outbox`, `agent_revocation_outbox`, `user_event_outbox`, `workspace_event_outbox`) in the same D1 batch as the
change that causes them. No network call runs inside that batch.

1. The request that caused the event queues it on `LOGOUT_QUEUE` after responding (`waitUntil`). A queue failure is
   logged as `event_queue_deferred` and left for the cron.
2. Every minute, the dispatcher sends due undelivered rows whose `next_attempt_at` has passed (and that were not queued
   in the last minute) using `LOGOUT_QUEUE.sendBatch` in batches of 100, capped at 500 rows per outbox table per tick so
   one stuck receiver cannot exhaust Worker subrequests.
3. The consumer signs the event at delivery and POSTs it to the app's **current** `backchannel_uri` with a
   10-second deadline and no redirects. Only a 2xx marks it delivered. A failure records `last_error`, increments
   `attempts` and schedules `next_attempt_at` with exponential backoff starting at 15 seconds and doubling up to a
   60-minute cap, retrying the queue message with that delay; after 5 queue retries the message goes to the dead-letter
   queue.
4. 24 hours after creation an undelivered event becomes `expired`, is audited as `backchannel_expired`, and is never
   signed or sent.

A message in the dead-letter queue does not lose the event: the outbox row stays pending and the cron re-queues it once
`next_attempt_at` has passed, until delivery or expiry. Use the dead-letter queue to see that an app is failing, then
fix the app or its `backchannel_uri`. An app with no `backchannel_uri` shows as `missing_uri` and its events stay
pending. Delivery is at least once, so apps must deduplicate the event `jti`.

The console's Configuration page shows pending counts, the oldest pending event and apps with no destination. Each
client page shows its undelivered and expired events with their last error.

## Monitoring and logs

`observability` is on with **invocation logs off**, because OAuth callback URLs carry codes and state in the query.
Application logs are structured JSON with a type, path and error code, never tokens, codes, links, secrets or
email addresses. Review any account-level Logpush or tracing separately, and check your log retention.

Watch for:

| Signal | Where | Meaning |
|---|---|---|
| `request_failed` | Logs | An unexpected 500 |
| `oidc_key_unreadable` | Logs and audit | A sealed key could not be opened ([incident](#incidents)) |
| `turnstile_unavailable`, `turnstile_degraded` | Logs and audit | Siteverify is down; email links go to existing active users only |
| `magic_delivery_failed`, `notice_failed` | Logs and audit | Email sending is failing |
| `sign_in_refused` | Logs and audit | A sign-in was refused or an email-link request sent no link. The audit log shows **Sign-in refused** and its reason. |
| `event_queue_deferred` | Logs | The queue refused a send; the cron will retry |
| `code_replay`, `agent_code_replay`, `agent_refresh_reuse` | Audit | A code or refresh token was used twice |
| `backchannel_expired` | Audit | An app missed an event for 24 hours |
| Dead-letter queue depth, cron failures, D1 latency | Cloudflare dashboard | Delivery or maintenance trouble |

Cloudflare rate-limit bindings count per location, not globally. The D1 budgets (per recipient, per address and
for agent actions) are separate and persistent. A missing rate binding fails the request; there is no fallback.

Search the structured logs by `type=sign_in_refused`, `realm_id`, `client_id`, `method` and `reason`.
`not_invited` means the app's admission rules did not grant access. `admin_address` means the realm's platform
roster barred the address. `account_unavailable` covers unusable accounts and provider conflicts.
`invalid_credentials` covers a wrong password, an account without a password, or an unknown email in password
sign-in. It appears only in logs, and the existing `password_failed` audit event still records the attempt.
`rate_limited` and `turnstile_failed` also appear only in logs. `link_skipped` covers other unsent links, including a
mail delivery failure, an invalid email-link request or an address outside the standalone console roster.
Requests stopped before a valid address or a browser-bound client is known log `null` for the unknown fields.
An audited refusal targets the app when there is one. It has no actor and stores the reason, method, client ID,
masked email and hash in its detail.

To find events for a candidate address, hash it locally after lowercasing, with no trailing newline. Search for
that digest in the logs or audit export. The digest is a match key and cannot be decoded into an address.

```bash
node -e 'const { createHash } = require("node:crypto"); console.log(createHash("sha256").update(process.argv[1].toLowerCase()).digest("hex"))' person@example.com
```

```sql
SELECT created, target, detail FROM audit
WHERE realm_id='acme' AND event='sign_in_refused'
  AND json_extract(detail,'$.email_hash')='<hex digest>'
ORDER BY id DESC;
```

Useful queries, run with `wrangler d1 execute <database> --remote --env <env> --command "<sql>"`:

```sql
SELECT realm_id, status, COUNT(*) FROM users GROUP BY realm_id, status;
SELECT COUNT(*), MIN(created) FROM logout_outbox WHERE delivered_at IS NULL AND delivery_state != 'expired';
SELECT COUNT(*), MIN(created) FROM agent_revocation_outbox WHERE delivered_at IS NULL AND delivery_state != 'expired';
SELECT app_id, COUNT(*) FROM agent_grants WHERE revoked_at IS NULL AND expires_at > unixepoch() * 1000 GROUP BY app_id;
SELECT event, COUNT(*) FROM audit WHERE created > (unixepoch() - 86400) * 1000 GROUP BY event ORDER BY 2 DESC;
```

## Backups and restore

Back up before every migration and every import:

```bash
wrangler d1 export <database> --remote --config wrangler.local.jsonc --env production --output backup.sql
```

Keep `SEALING_KEY` backed up separately: a database backup without it cannot sign anything or read TOTP secrets.

`wrangler rollback --config wrangler.local.jsonc --env production` returns the Worker to its previous version. Migrations are not rolled back.
Restore a backup only if a migration itself is wrong, and treat that as an incident: a restore loses every session,
grant and audit row written since the backup.

## Provider apps, per realm

Each realm registers its own app with each provider, so the consent screen shows that brand. Put the client id in
the realm's `providers` config and each secret in a Worker secret named by `{"env": "NAME"}` ([Realms](REALMS.md)).
A provider is offered only to apps that list its id in `sign_in_methods`; a missing credential fails explicitly.

| Provider | Register | Callback URL |
|---|---|---|
| GitHub | An OAuth app. Imprim asks for `read:user user:email` and uses PKCE. GitHub shows the client secret once. | `<issuer>/auth/github/callback` |
| Google | A Google Auth Platform OAuth client of type Web application. Imprim asks for `openid email` and uses PKCE. While the app is in Testing, only listed test users can sign in. | `<issuer>/login/google/callback` |
| Microsoft | An app registration (Microsoft Entra ID) with a Web redirect URI and a client secret. Set `tenant` to `common`, `organizations`, `consumers` or a tenant id. | `<issuer>/login/provider/<id>/callback` |
| Apple | A Services ID (the `client_id`) with Sign in with Apple, and a key: `team_id` and `key_id` in config, the PKCS#8 PEM in the secret that `private_key` names. Apple posts the callback (`form_post`). | `<issuer>/login/provider/<id>/callback` |
| Any OIDC issuer | A confidential client for the authorization code flow. `issuer` must equal the discovery document's `issuer`. Scopes default to `openid email profile`; `token_auth` is `client_secret_basic` (default) or `client_secret_post`. | `<issuer>/login/provider/<id>/callback` |
| Turnstile | A widget listing the realm's hostname. Imprim checks the action `sign_in` and the hostname. | None |
| Email | Cloudflare Email sending enabled for the sender's domain. | None |

`<issuer>` is the realm's issuer origin, such as `https://id.example.com`, and `<id>` is the provider's key in
`providers`. Imprim pins Google's endpoints from its discovery metadata, accepts only RS256 Google ID tokens and
never stores provider access tokens. A provider's email links an existing account or satisfies `allowed_domains`
only when its domain is in that provider's `trusted_domains` (with a pinned tenant for Microsoft), or for Google with
a signed `hd`.

Turnstile: with both keys absent, email sign-in runs without a challenge (for development). With one key, requests
fail with `turnstile_config`. Do not use Cloudflare's dummy test keys on a real issuer.

## Agent metadata egress

Fetching an agent's client ID metadata document or `jwks_uri` has one fixed dependency: Cloudflare DNS over HTTPS
(`https://cloudflare-dns.com/dns-query`), then the document itself over Workers global fetch. Both A and AAAA answers
must be public addresses. A failure stops the request with `invalid_client_metadata`, with no other resolver, no
stale copy and no switch to dynamic registration. DNS checking is not connection pinning, so qualify private-address
and DNS-rebinding refusal on your own deployment before turning agent access on. Do not run this fetcher on a
general-purpose server without connection-pinned egress.

## Importing existing users

When an app moves to Imprim, import its users so each keeps their id as `sub`:

1. Export users and provider identities to JSON, outside Git. The shape is documented at the top of
   `scripts/import-users.mjs`.
2. Generate SQL for a realm. The script validates the whole file before printing anything and makes no network
   calls:

   ```bash
   node scripts/import-users.mjs export.json default > import.sql
   ```

3. Back up D1, review the SQL, then apply it:

   ```bash
   wrangler d1 execute <database> --remote --config wrangler.local.jsonc --env production --file import.sql
   ```

   D1 does not apply a large file as one transaction. On a conflict, stop, resolve it deliberately and rerun. A
   rerun keeps ids and never reactivates a blocked or deleted user or relinks a provider id.
4. Check counts and duplicates:

   ```sql
   SELECT status, COUNT(*) FROM users GROUP BY status;
   SELECT lower(email), COUNT(*) FROM users GROUP BY realm_id, lower(email) HAVING COUNT(*) > 1;
   SELECT i.provider_id FROM user_identities i LEFT JOIN users u ON u.id = i.user_id WHERE u.id IS NULL;
   ```

Keep the app's old authentication tables until the switch has run cleanly for at least a week.

## Release gates

Before a release reaches people, on staging:

- `npm run check`, `npm run test:quiet`, and `npm --prefix apps/web run check` (slim build, size budgets, `fire lint --copy`, screen/REST contracts, Playwright smoke tests in all five languages, and the 116-screen `fire review` gate) pass on the release commit.
- Each sign-in method an app enables works end to end in Chrome and Safari, including Turnstile and the CSP.
- Real email reaches Gmail, Outlook and iCloud inboxes.
- An agent connects by code flow and by device code; a revocation reaches the app's back-channel URI; an admin
  block ends the app session.
- Agent metadata fetches refuse private addresses and DNS rebinding from the deployed Worker.
- `/token` latency is acceptable from the regions your apps run in.
- The OpenID conformance suite passes against staging (Basic, Config, RP-Initiated Logout and Back-Channel Logout passed
  on staging; self-certification submission to the OpenID Foundation remains, see [OpenID certification](CERTIFICATION.md)).

[Security](SECURITY.md#not-yet-verified-live) lists what has not been verified on a live deployment.

## Incidents

- **A signing key may be exposed.** Revoke it (`POST /admin/api/keys/<kid>/revoke`), confirm the new `kid` in JWKS,
  and ask app owners to confirm they refetched. Review `token_issued` and `agent_token` audit rows for the period.
- **`oidc_key_unreadable`.** Check that `SEALING_KEY` is the expected secret on this environment. Do not change the
  sealing key to clear it. Confirm sign-in and JWKS work before continuing a rollout.
- **Code replay or refresh reuse.** The access token or grant is already revoked. Find the client and person in
  audit, and contact the app or agent author if it repeats.
- **An account is taken over.** Block the user in the console (this ends sessions, revokes grants and notifies
  apps), then reset their second factor (`reset-mfa`, with a reason) before unblocking.
- **Turnstile or email is down.** Turnstile degrades to existing active users only, under tighter limits; new
  sign-ups wait. Email failures are audited; the public answer stays neutral.
- **Back-channel events are piling up.** Check Configuration for apps without a destination and the client page for the
  last error. Events expire after 24 hours, so fix the receiver within that window.
- **A migration went wrong.** Roll back the Worker, then restore the pre-migration backup. Anything written since
  is lost.

Report a vulnerability in Imprim itself privately ([SECURITY.md](https://github.com/Vibernt/imprim/blob/main/SECURITY.md)).
