# Shared workspaces

Status: built (migrations `0024`, `0027`, `0029`, `0030`, `0031`, `0037`, `0038` and `0039`; `imprim-client` `0.13.0`, `imprim-worker` `0.2.0`). This page is the specification; the code matches it.

By default each app keeps its own workspaces, memberships and roles, and Imprim only admits people per app. A realm
can instead hold **shared workspaces** for a family of products. Imprim then keeps each workspace's members, base
roles, invitations and products, and every product that opts in reads them. An invitation from any product counts
for all the products the workspace uses. Products keep everything product-specific, including finer roles.

## Concepts

- **Realm switch.** A realm's config sets `"workspaces": "on"`. Without it, the workspace API answers 404 and nothing
  below applies.
- **Product.** A short name (`^[a-z][a-z0-9-]{1,39}$`) set on each participating app (`clients.product`). A product
  can have several apps, for example a web app and an operator console. A workspace uses products, not apps.
  Through the app API an app manages only its own product; other products join through their own apps or the console.
- **Participation.** `clients.workspaces` is `app` (the default, today's behaviour) or `shared`. Only `shared` apps
  with a `product` use anything on this page.
- **Workspace.** `id` is `ws_` plus 32 lowercase hex characters, permanent and never reused. An import may keep an
  existing product id if it matches `^[A-Za-z0-9_-]{1,64}$` and is unused. `kind` is `team` or `personal`. `status`
  is `active` or `closed`; closing never deletes the row.
- **Base roles:** `owner`, `admin`, `member`, `viewer`, in that order of power. A team workspace keeps at least one
  owner once its first owner joins. Only an owner can grant or remove a member's `owner` role. A personal workspace
  has exactly one member, its owner, and takes no invitations.
- **Version.** Every workspace has an integer `version`, raised by one in the same batch as every change to its
  name, members, roles, products or status. Each event carries the version after the change.

## Schema (migration `0024_workspaces.sql`)

```sql
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY, realm_id TEXT NOT NULL REFERENCES realms(id),
  kind TEXT NOT NULL CHECK(kind IN ('team','personal')), name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','closed')),
  personal_owner TEXT UNIQUE REFERENCES users(id),           -- set only for kind='personal': one per person
  version INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, closed_at INTEGER,
  CHECK((kind='personal') = (personal_owner IS NOT NULL))
);
CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member','viewer')), created INTEGER NOT NULL, updated INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, user_id)
);
CREATE INDEX workspace_members_user ON workspace_members(user_id);
CREATE TABLE workspace_products (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), product TEXT NOT NULL, created INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, product)
);
CREATE INDEX workspace_products_product ON workspace_products(product);
CREATE TABLE workspace_invitations (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), email TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member','viewer')), invited_by TEXT REFERENCES users(id),
  via_client TEXT, created INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  accepted_at INTEGER, accepted_by TEXT REFERENCES users(id), revoked_at INTEGER
);
CREATE UNIQUE INDEX workspace_invitations_open ON workspace_invitations(workspace_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX workspace_invitations_email ON workspace_invitations(email);
CREATE TABLE workspace_resources (                              -- agent resource URLs a product registered
  resource TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), client_id TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE INDEX workspace_resources_workspace ON workspace_resources(workspace_id);
CREATE TABLE workspace_holds (                                  -- a product refusing a close, e.g. an unpaid balance
  workspace_id TEXT NOT NULL REFERENCES workspaces(id), client_id TEXT NOT NULL, reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 200),
  created INTEGER NOT NULL, PRIMARY KEY(workspace_id, client_id)
);
CREATE TABLE workspace_event_outbox (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, workspace_id TEXT NOT NULL, user_id TEXT,
  event TEXT NOT NULL CHECK(event IN ('workspace-member-added','workspace-member-removed','workspace-role-changed',
    'workspace-updated','workspace-products-changed','workspace-closed')),
  payload TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload)), version INTEGER NOT NULL, uri TEXT, created INTEGER NOT NULL,
  queued_at INTEGER, delivered_at INTEGER, delivery_state TEXT NOT NULL DEFAULT 'pending', last_error TEXT
  -- migration 0037 adds attempts, next_attempt_at and last_attempt_at for exponential retry backoff
);
-- the same three indexes user_event_outbox has: pending, retention, expiry
ALTER TABLE clients ADD COLUMN product TEXT CHECK(product IS NULL OR (length(product) BETWEEN 2 AND 40));
ALTER TABLE clients ADD COLUMN workspaces TEXT NOT NULL DEFAULT 'app' CHECK(workspaces IN ('app','shared'));
ALTER TABLE clients ADD COLUMN personal_workspaces TEXT NOT NULL DEFAULT 'off' CHECK(personal_workspaces IN ('off','on'));
ALTER TABLE clients ADD COLUMN workspace_admin TEXT NOT NULL DEFAULT 'off' CHECK(workspace_admin IN ('off','on'));
ALTER TABLE clients ADD COLUMN initiate_login_uri TEXT;      -- the product's own sign-in page, linked from invitations
ALTER TABLE client_admissions ADD COLUMN source TEXT NOT NULL DEFAULT 'app' CHECK(source IN ('app','workspace'));
```

## Proving who is acting (`actor_token`)

Every app API call that changes a workspace on a person's behalf, and the joinable workspace list, carries `actor_token`.
This is an ID token Imprim issued to the calling app for that person. Imprim verifies it as `ownIdToken` does
(`oidc/logout-hint.mjs`): its own signature, `aud`
equal to the calling client, an `iat` within the last 30 days, and a `sid` naming a session that is still live in
`sessions` for that `sub`, whose user is active. An expired ID token is accepted while its session lives and its `iat`
is within 30 days; an older token or a signed-out session is refused. The acting
person's role is then read from `workspace_members`, never taken from the app. Calls without a person, such as holds,
resources and membership reads, use the app's credentials alone.

## App API

All calls authenticate the app with its client credentials (Basic or `client_secret_post`), are limited by
`API_LIMITER` like `/v1/grants`, and need the app to be `shared` with a `product` in a realm with workspaces on. An
app normally sees only workspaces that use its product (`404` otherwise). The joinable list shows workspaces the
person owns where the app's product is absent. The products endpoint lets an eligible app join an active workspace
in its realm by adding its own product. Bodies are JSON. Errors use the existing
`{ error, error_description }` shape.

| Call | Who | Does |
|---|---|---|
| `GET /v1/memberships?sub=` | app | `{ memberships: [{ workspace_id, name, kind, created_via, role, products, version }] }` for active workspaces using the app's product |
| `POST /v1/workspaces/joinable` | app with `workspace_admin` on, acting for an owner | Body `{ actor_token }` → `{ workspaces: [{ workspace_id, name, kind, created_via, products, version }] }` for active team workspaces in the realm that the person owns and that do not use the app's product. Ordered by name, then id. At most 100 results, with no pagination. |
| `GET /v1/workspaces/{id}` | app | `{ workspace_id, name, kind, created_via, status, products, version }`; `created_via` is `"signup"` for a [sign-up](SIGNUP.md) workspace, otherwise `null` |
| `GET /v1/workspaces/{id}/members?limit=&cursor=` | app | `{ members: [{ sub, email, role }], next_cursor, version }`, oldest first; cursor as in `/v1/grants` |
| `POST /v1/workspaces` | app with `workspace_admin` on, or any shared app for `kind: "personal"` with `personal_workspaces` on | Team body `{ name, products, first_owner_email, actor_token }`. Omit `products` to use the app's product, or pass exactly that product in a one-item array. The first owner is invited as `owner`, or added at once when it is the actor. Personal body `{ kind: "personal", name, actor_token }`. The actor becomes owner, one per person (`409` if one exists). |
| `PATCH /v1/workspaces/{id}` | actor admin+ | `{ name, actor_token }` |
| `POST /v1/workspaces/{id}/products` | app with `workspace_admin` on, acting for an owner or realm admin | `{ add: [], remove: [], actor_token }`; an omitted list counts as empty. Every entry must be the app's own product. Adding it can join an active workspace in the app's realm even when the app could not read it before. |
| `POST /v1/workspaces/{id}/invitations` | actor admin+ (owner for role `owner`); team only | `{ email, role, actor_token }` → `201 { invitation_id, expires_at }`; 30 days; one open invitation per email (re-inviting replaces it); sends one email |
| `GET /v1/workspaces/{id}/invitations` | app | open invitations `{ invitations: [{ invitation_id, email, role, expires_at }] }` |
| `DELETE /v1/workspaces/{id}/invitations/{invitation_id}` | actor admin+ | `{ actor_token }` |
| `POST /v1/workspaces/{id}/members/{sub}` | actor admin+ (owner to grant or take `owner`) | `{ role, actor_token }` |
| `DELETE /v1/workspaces/{id}/members/{sub}` | actor admin+, or the member themself | `{ actor_token }`; refused if it would leave no owner |
| `POST /v1/workspaces/{id}/close` | actor owner, or an eligible app acting under the unjoined or realm-admin rules below | `{ actor_token, confirm?, release_own_hold? }`; if supplied, `confirm` must exactly match the current workspace name. Returns `409 workspace_held` with the reasons while any hold exists. With `release_own_hold: true`, the calling app's own hold does not block and is deleted in the same write, only if the close commits; other apps' holds still block. |
| `PUT` / `DELETE /v1/workspaces/{id}/holds` | app | `{ reason }`; one hold per app per workspace |
| `PUT` / `DELETE /v1/workspaces/{id}/resources` | app | `{ resource }`; the resource must sit under the app's own `agent_resource_prefixes`. PUT also takes `name`, trimmed to 1–80 characters without control characters. An omitted or null name keeps the current name and an empty string clears it. PUT returns `200` with the workspace snapshot. An unchanged registration leaves the version unchanged. A name change is audited as `workspace_resource_named`. A registration held by another workspace or app, or a workspace-choice URL, returns `409`. |
| `POST /v1/workspaces/{id}/machine-clients` | participating app with agent access | `{ name, jwks, scopes, resources }` → `201 { request_id, approval_url, expires_at }`. |
| `GET /v1/workspaces/{id}/machine-clients/requests/{request_id}` | requesting app | `{ request_id, status, service_client_id?, expires_at }`; an unanswered request past its deadline reads as `expired`. |
| `GET /v1/workspaces/{id}/machine-clients` | participating app | `{ machine_clients: [{ client_id, name, scopes, resources, accountable_sub, created, expires_at, last_used, status }] }` for that app. Status is `active`, `expired` or `disabled`. |
| `DELETE /v1/workspaces/{id}/machine-clients/{client_id}` | workspace owner, admin or accountable person | `{ actor_token }` → `{ client_id, disabled: true }`; the app can disable only its own workspace clients. |

An app with `workspace_admin='on'` and a valid `actor_token` can send or resend an `owner` invitation, revoke an
invitation, or close an active team workspace that uses its product and has zero members. Any hold still blocks
close. The write checks that the roster is still empty and records `unjoined: true` in the audit detail.

For product operator consoles, an app with `workspace_admin='on'` can also close a workspace that uses its product
(or manage its own product on a workspace) on behalf of a realm admin. The actor must be an active user with a verified
email and `role='realm'` on that realm's admin roster, and their live session must have passed a second factor
(`mfa_at IS NOT NULL`; otherwise the endpoint returns `403 mfa_required` asking them to confirm their second factor).
Closing requires sending the current workspace name as `confirm`. A close authorized only by
this rule records `realm_admin: true` in the audit detail.
Closing removes members' workspace-sourced admissions to apps whose products they no longer reach and queues
back-channel logout for those apps. It also revokes members' live agent grants on registered workspace resources and
disables workspace machine clients. Removing a product from a workspace runs the same teardown for affected members: it
queues back-channel logout, deletes `source='workspace'` admissions for apps whose product those members no longer
reach through another workspace, revokes affected workspace agent grants, and disables that app's workspace machine
clients. The workspace and its resource registrations are retained.

Rules every change enforces in one `DB.batch`, guarded so concurrent writes cannot break them: the workspace is
active; `version` rises by one; a joined team workspace keeps at least one owner (`409 last_owner`, which also blocks
account self-deletion or admin deletion while the person is the sole owner of an active team workspace); any active hold
on a personal workspace blocks account self-deletion or admin deletion (`409 workspace_held`); a personal
workspace never gains a second member; the matching events go into the outbox; an `audit` row records actor and change.

## Adding a product to an existing workspace

Set `join_workspaces='on'` on a shared app to offer an existing team workspace during sign-in. If normal
admission refuses an interactive app request, Imprim offers up to 20 active team workspaces the signed-in person
owns in the realm and whose products do not include the app's product. The owner can choose a workspace or decline.
Confirming adds the product and resumes the same authorization request through normal admission and any required MFA.
Declining returns `access_denied` to the app. Agent requests and `prompt=none` requests skip this step.
The hosted setting grants only this owner-confirmed action and can be enabled independently of `workspace_admin`.

If there is no join offer and the signed-in person belongs to an active team that does not use the product, Imprim
shows `/workspace-access`. It names up to five eligible teams the person belongs to and tells them whom to contact.
**Back to {app}** submits a same-origin form in the original browser and returns the usual `access_denied` once.
Without an eligible team, or for an agent or `prompt=none` request, admission keeps its usual refusal.

Use the app API when the person can already sign in to the calling app and the app provides its own product-joining
interface. This path requires `workspace_admin='on'`.

1. Call `joinableWorkspaces({ actorToken })` from the app server with the ID token issued to this app. Realm admins see
   only the workspaces they own and can manage other workspaces in the console.
2. Ask the person “Use &lt;workspace&gt; for &lt;product&gt;?” When they confirm, call
   `setWorkspaceProducts(id, { add: [ownProduct], remove: [], actorToken })`.
Both paths queue [`workspace-products-changed`](#events) events for the workspace's products' back-channel apps.
The joining app provisions its own product for the workspace, and the workspace appears in that app's memberships.
Hosted joins record `via: 'sign_in'` in the workspace audit detail.

## Signing in to a shared app

`admitSession` and `admitted` (`services/admission.mjs`) admit a person to a `shared` app when any of these hold:

1. an existing admission with `source='app'` (today's policy: open signup, an app-scoped `/v1/invitations` invitation,
   or an allowed domain); this is how a guest who only shares one object in one product signs in;
2. membership of an active workspace that uses the app's product;
3. an open, unexpired workspace invitation for the email to a workspace that uses the app's product, with `mailbox` or
   `provider` proof (never `claim`). Signing in accepts every such invitation in one batch: the member is added with
   the invited role, the invitation is marked accepted, the version rises and events go out.

Admission through 2 or 3 is recorded with `source='workspace'`. When a person leaves (or loses through closing) the
last active workspace that uses a product, in the same batch: their `source='workspace'` admissions to that
product's apps are deleted, those apps get a back-channel logout for the person (`logoutStatements` scoped to those
clients), and their agent grants whose resource is registered to that workspace are revoked through
`agent_revocation_outbox`. A person removed from one workspace but still in another that uses the product keeps their
admission; only the grants for the workspace they left are revoked.

## Agents

At agent consent, when the resource is registered in `workspace_resources` for an active workspace, the person must
be a member of it (`access_denied` otherwise) and the consent page shows the workspace's name. An optional resource
name appears above its URL on consent and in Connected agents.

Alternatively, a shared-workspace app can reserve up to five exact product-wide URLs under its own resource
prefixes in `agent_workspace_resources`, for example `https://app.example/mcp`. Each person chooses an active
workspace they belong to that uses the product. The grant and its access tokens carry the selected `workspace_id`,
and the token audience stays the resource URL. Removing the person, removing the product from the workspace, or
closing the workspace revokes the affected grants with a durable revocation event. The app checks the person's
current role in the selected workspace on every call. [Agent access](AGENT_ACCESS.md#one-resource-for-all-workspaces)

## Events

Workspace events use the existing outbox, queue, retries, 24-hour expiry and `jti` deduplication. Each is a signed
`secevent+jwt` posted as `workspace_token` to the app's `backchannel_uri`, with claims `iss`, `aud` (the client id),
`jti` (the outbox id), `iat`, `exp` (`iat`+300), `toe`, `sub` (the affected person, member events only) and
`events: { "<issuer>/events/<event>": payload }`.

| Event | Payload |
|---|---|
| `workspace-member-added` | `{ workspace_id, version, role }` |
| `workspace-member-removed` | `{ workspace_id, version }` |
| `workspace-role-changed` | `{ workspace_id, version, role }` |
| `workspace-updated` | `{ workspace_id, version, name }` |
| `workspace-products-changed` | `{ workspace_id, version, products }` |
| `workspace-closed` | `{ workspace_id, version }` |

Recipients: every `shared` app in the realm with a `backchannel_uri` whose product the workspace uses, computed when
the change commits; for `workspace-products-changed`, the products before and after. An app applies an event only if
its `version` is higher than the one it holds for that workspace, and catches up with the members list.

## Account workspaces

In a realm with shared workspaces enabled, **Account › Workspaces** lists the active workspaces the person belongs to.
Each record at `/account/workspaces/{id}` shows the roster and its products. App names link to their registered
sign-in pages when the app is listed or the person has a live admission. A product with no participating apps
appears by its product key.

Owners can rename the workspace and grant or remove the owner role. On a team, owners and admins can view, send,
re-send and revoke invitations and manage the roster. Re-sending replaces the previous invitation with one for the
same email and role. Only an owner can send or re-send an owner invitation. Anyone on the team can leave as long as
an owner remains. Personal workspaces have a single member and offer rename and product information.

Membership changes follow the same versioning, back-channel delivery and access teardown as the app API. Account
actions use the person's live session and workspace role. Realm administrators use the separate console for
administrative duties. Product changes stay in the hosted join step and the console. See the
[account API](PROTOCOL.md#account-workspaces).

## Console and tools

- `/admin/workspaces`: list (name, kind, status, products, members), detail (members, open invitations, products,
  resources, holds, recent audit), create, rename, close, add or remove products, and invite as a realm admin.
- The app editor and `scripts/seed-client.mjs` gain `product`, `workspaces`, `personal_workspaces`,
  `workspace_admin` and `initiate_login_uri`.
- `scripts/realm.mjs` accepts `"workspaces": "on"` in a realm config.
- `scripts/import-workspaces.mjs`: offline, like `import-users.mjs`. Input JSON lists each product's workspaces with
  members (`sub`, `role`) and open invitations. `--dry-run` prints a report: the workspaces to create, and proposed
  pairs where the same person owns a workspace in two products. A pairs file confirms them. Output is SQL to review.

## Email

The `workspace_invitation` email names the inviter, workspace and products in the recipient's language. For
account and console invitations, its button leads to the registered `initiate_login_uri` of the participating app
the inviter most recently signed in to across the workspace's products. If none of the apps with an address has
a recorded sign-in for the inviter, Imprim chooses the first by display name. For app-sent invitations, the button
uses the inviting app's address. The issuer's administrator sign-in page is never an invitation destination.
If no eligible app has an address, Imprim refuses the invitation with `409 no_sign_in_address`.

## Machine clients

A shared app with `agent_access` enabled can request an unattended machine identity for an active workspace
that uses its product. Keep the private keys with the machine. The request carries a name of 1–100 characters,
a JWKS of 1–5 public P-256 or RSA-2048+ keys with distinct key IDs, at least one distinct catalogue scope and
1–5 distinct exact resource URLs. Each resource must be registered to the workspace by this app or listed in
the app's `agent_workspace_resources`.

Send the approver to the returned Imprim `approval_url`. A signed-in owner or admin can approve or deny the
request within 24 hours. Imprim shows the scopes, resources, key thumbprints and expiry, and applies the app's
agent consent MFA rule. A workspace can have up to 10 unexpired pending requests and 20 enabled, unexpired machine
clients across apps. A request at either limit returns `409 limit_reached`. Poll the request status for the
service client ID after approval.

The approver is the accountable person. Their existing Imprim subject is the `accountable_sub` claim, alongside
`workspace_id`. The machine authenticates as `service:<id>` using `private_key_jwt` and requests one exact resource
at a time. Use `workspace_id` to constrain access to the expected workspace and apply app policy to the service
identity and approved scopes.

Imprim checks on issuance and introspection that the client is enabled and unexpired, the workspace is active
and still uses the app's product, and the accountable person is active, unmerged, and still an owner or admin.
It checks that the audience is still registered to the workspace or available for workspace choice. Access
tokens last 60 seconds. The accountable person can renew a live client for the app's current
`agent_max_grant_days` or disable it from Account › Agents. The realm admin console can also disable it.
[Machine tokens](PROTOCOL.md#machines-introspection-revocation-and-the-app-grant-api).

## Client `0.13.0` and `imprim-worker` `0.2.0`

Client `0.8.0` added these calls; `0.8.1` lets `handleCallback(url, values, { idToken: true })` return
`{ claims, idToken }` for `actor_token`. Client `0.8.2` refuses redirects so the client works inside Cloudflare Workers.
Client `0.8.3` types `created_via`. Client `0.9.0` adds `joinableWorkspaces`; `0.9.1` sends an omitted `add` or `remove` as an empty list; `0.10.0` adds
`user(sub)`. Client `0.11.0` adds `closeWorkspace(id, { releaseOwnHold: true })`. Client `0.12.0` reads the
workspace claim in access tokens and supports `registerWorkspaceResource(id, resource, { name })` and [machine clients](#machine-clients).
Client `0.13.0` adds `verifyWorkspaceEventToken`, `handleWorkspaceEvent`, and configurable `timeoutMs` (default 10 s).

On Cloudflare Workers, [`imprim-worker` `0.2.0`](https://github.com/Vibernt/imprim/blob/main/packages/imprim-worker/README.md)
adds pluggable D1 and SQLite Durable Object workspace sync on top of `imprim-client`: full-snapshot version-gap recovery,
mid-pagination version-conflict rejection, product-removal closure/reopen, permanent `workspace-closed` tombstones (even
for unsynced workspaces whose upstream snapshot returns `404`), login reconciliation, and periodic sweeps.

`memberships(sub)`, `joinableWorkspaces({ actorToken })`, `workspace(id)`, `workspaceMembers(id, { limit, cursor })`,
`createWorkspace`, `renameWorkspace`, `setWorkspaceProducts`, `inviteToWorkspace`, `workspaceInvitations`,
`revokeWorkspaceInvitation`, `setMemberRole`,
`removeMember`, `closeWorkspace`, `holdWorkspace`, `releaseWorkspace`, `registerWorkspaceResource`,
`unregisterWorkspaceResource`; and `verifyBackchannel` returns `kind: 'workspace'` for a `workspace_token`, with
`{ event, workspaceId, sub, version, payload, jti }`. Calls on a person's behalf take `actorToken`.

## Self-serve sign-up

Realms and apps can opt in to [self-serve sign-up](SIGNUP.md), which creates a team workspace for the app's
product after mailbox verification.

## Not in this version

Agents changing membership, workspace claims in the ID token, and translated console pages.
