# Account and admin interface

Status: built. This page is the specification for Fire 0.19.3 and the Lit account and admin interface; the code matches it.

## What changes and what does not

- **The Worker stays dependency-free.** It imports nothing from npm at run time. It serves the protocol, the APIs, the
  screens that handle credentials, and the built interface as static files.
- **Server-rendered, unchanged in kind:** sign-in, check email, signed in and signed out, refusals, magic-link
  confirm, the second-factor challenge, workspace join, device-code entry and result, agent consent, workspace machine approval and result, logout confirm and result, the
  signed-out account page, every OIDC endpoint and every email. These handle credentials, carry a per-page
  `form-action`, take the brand per request and run mid-protocol. Consent, second-factor, workspace-join,
  machine-approval, logout, and `/login` email-link, sign-up and password forms post natively without JavaScript
  (`POST /login` reuses the same Origin, browser-binding, Turnstile and rate-limit checks); small external scripts
  (`/assets/sign-in.js`, `/assets/sign-in-any-browser.js`, `/assets/passkey.js`) progressively enhance email-link and
  password submission in place and drive WebAuthn passkeys.
- **Built with Lit and Vite:** the account area (`/account/*`) and the admin console (`/admin/*`). They form one
  single-page app with two areas, talking to JSON APIs.

## Fire

- Fire v0.19.3 (commit `9876d57`), MIT, from its public repository: both the root `package.json` (a dev dependency, for
  the Worker, scripts and tests) and `apps/web/package.json` pin `"fire-design": "github:vidhatanand/firedesign#v0.19.3"`.
  Upgrading Fire means changing that tag in both and recording it here and in `docs/fire/README.md`.
- The Worker imports Fire's modules (`icons.js`, `palettes.js`, `typefaces.js`) as `fire-design/fire/js/…`; Wrangler
  bundles them. They are the only imports outside `apps/server/src` that `npm run check` allows.
- `apps/server/public/fire/` is build output: `scripts/build-fire.mjs` copies `node_modules/fire-design/fire/` into it,
  with Fire's `LICENSE` and `NOTICE`. It is not committed. Run `npm ci` once before `npm test`.
- Fire's interface labels (menu, sidebar, show and hide, copied) come from the page: server pages and the app emit
  `<script type="application/json" data-fd-labels>` from the catalogues, before Fire's first label.
- Stopgaps follow Fire's rule 10: never restyle an `fd-` class; ask for a variant in `docs/fire/REQUESTS.md`. Own
  tokens and classes carry the prefix `im-` (set as `"fire": { "prefix": "im" }` in the app's `package.json`).
- Fire's lints read only `html`-tagged templates, `.html` files, JSX and Vue. The app's templates are Lit `html`.

### Hosted sign-in pages

App and realm pages follow Fire’s `auth-centered`. The shared `heading` and `result` helpers use
the left-aligned `fd-stack` from `auth` inside that card, so the heading, badge, text and form
share an edge. This keeps long values readable and gives the form and its feedback one reading
order. The brand row, Powered by line and legal footer sit centred outside the card. The
footer groups its links on one line and puts the legal name above them on phones.

The console follows the split `auth` reference with Graphite, forced dark mode and Geist, with
a short patterned wordmark band on phones. Error pages follow the situation and recovery action
from Fire’s `not-found` reference inside the same sign-in layout. Hosted pages load no Fire
boot or UI bundle. Imprim’s `/imprim/forms.js` upgrades the one-time-code and recovery-code
controls where used. The small, hashed local stylesheet contains Imprim’s layout classes and
tokens for the console, mobile verification widget and legal footer.

## The app (`apps/web`)

- Built on Lit in light DOM and `fire-design/app-shell` (`createFireLight<T>` from `fire-design/app-shell/screen`,
  `fire-design/app-shell/css`, `iconMode: 'svg'` from `fire-design/app-shell/chrome`, `readCookie` from
  `fire-design/app-shell/api`, and `fire-design/app-shell/testing` in `apps/web/scripts/contracts.test.mjs`), with
  `fire slim` in the Vite build, size budgets and `npm --prefix apps/web run check`. TypeScript.
- `vite build` with `base: '/'` and `build.assetsDir: 'ui'`, output in `apps/web/dist/`. `npm run build` copies
  `dist/ui/` to `apps/server/public/ui/` (hashed files, cached immutable) and `dist/index.html` to
  `apps/server/public/ui/index.html` (never cached). The router's base is `/`.
- **Serving.** The Worker answers every `GET` for `/account` and `/account/*` and for `/admin` and `/admin/*` that asks
  for HTML, after its own JSON and protocol routes. It reads `index.html` through the static-assets binding (`ASSETS`)
  and, with `HTMLRewriter`, sets per request: `lang`, the brand's `<html>` attributes, the brand stylesheet link
  (`/assets/theme.css?v=…`) in `<head>`, the realm's custom favicon when configured, the brand name and logo
  (`data-fd-brand`), and the `data-fd-labels` JSON for
  the person's language. It sends the shell's Content-Security-Policy as a header: `default-src 'self'; script-src
  'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none';
  base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. Any signed-out request for `/account` or `/account/*`
  shows the signed-out account page (sign in to an app first). Only signed-out `/admin` and `/admin/*` routes redirect
  to `/admin/login?next=…`.
- **Areas and roles.** Two route groups: account (every signed-in person) and admin (realm admins; the Platform group
  for platform admins). Guards read `/v1/me`. A person who is not an admin never receives admin routes in the
  navigation, and the server refuses every admin API call regardless. An admin whose session does not pass the
  console's rules yet (an administrator sign-in within the hour, an enrolled second factor checked within the hour:
  `admin_ready` false) sees no admin pages either, only "Open admin console", a full page load that the server turns
  into the sign-in, second-factor or enrolment step it needs.
- **Language.** The account area is translated; admin is English. The app's own strings are English message ids
  through `t()` and `tPlural()`, the same ids and catalogues as the server. The Worker serves only the SPA's own keys
  at `GET /v1/i18n/<locale>.json` (filtered by `apps/server/src/i18n/web-keys.mjs` and cached by catalogue hash),
  keeping server-only and email-only strings off the wire. `scripts/i18n.mjs` scans `apps/web/src` for ids and verifies
  both the catalogues and `web-keys.mjs` (regenerate with `node scripts/i18n.mjs sync-web-keys`), so any missing or
  drifted translation fails `npm run check`.
- **Branding page** keeps Fire's Tweaks panel with every palette, type set, preset look (including `frost`) and dial
  (including `surfaces: "glass"`), loaded with that route only. Its live sign-in preview card matches the hosted sign-in
  layout, and leaving with unsaved changes prompts (`beforeunload` + Fire dialog). The stored look maps to and from
  Fire's theme record with `expandTheme`.

## APIs

- `GET /v1/me`: `{ sub, email, initials, locale, admin: null | 'realm' | 'platform', admin_ready: bool, mfa: bool,
  fresh_until, workspaces_available, realm: { id, display_name } }`. `admin_ready` is true only when the session passes every admin console
  rule (`adminBlock` in `admin/auth.mjs`, the same check the console enforces). Signed out: 401 `login_required`.
- Account Workspaces appears when `workspaces_available` is true. The phone tabs are Apps, Workspaces, Agents,
  Security and More, which contains Profile, Sessions and Sign out. See [the account API](PROTOCOL.md#account-workspaces).
- Account: `/v1/account/*` JSON for every account screen (profile and email change, sessions and apps, agents and
  their labels and revocation, security: factors, passkeys, recovery codes, password set and change, deletion). Admin:
  `/admin/api/*` extended to cover every console screen, including client draft creation, activation and deletion
  (`POST /admin/api/clients/:id/delete-draft`). Each handler reuses the service functions the HTML pages
  call today; no rule moves into the client.
- `GET /v1/account/agents` includes nullable `label`, `approved_device` and `approved_location` for each grant.
  The device and location describe the browser used to approve. `POST /v1/account/agents/label` takes JSON
  `{ grant_id, label }` to name a connection privately. An empty name clears it. The UI edits active connections only;
  the API accepts expired and revoked connections too. The same session, Origin and CSRF checks apply.
- `GET /v1/account/agents` also returns `machine_clients` for the accountable person. Session-protected POSTs to
  `/v1/account/machine-clients/renew` and `/v1/account/machine-clients/disable` take `{ client_id }`.
- Session cookie as today. Every `POST`, `PUT`, `PATCH` and `DELETE` needs the CSRF header `x-csrf-token` equal to the
  `__Host-vi_csrf` cookie, and a same-origin `Origin`. Errors are `{ error, error_description }`. In `/admin/*`, the
  client maps 401 `login_required` and 403 `reauth_required` (the admin freshness rule) to `/admin/login?next=…`. In
  `/account/*`, 401 `login_required` reloads the page so the server shows the signed-out account page, while account
  `reauth_required` errors display the server's instructions in place. In both areas, 403 `mfa_required` redirects to
  `/account/mfa?next=…&verify=1`, and 403 `mfa_enrolment_required` redirects to `/account/mfa?next=…`.
- Every API gets negative tests: no session, wrong CSRF, cross-origin, wrong role, stale freshness.

## Screens

- Lit screens: account Profile, Apps, Workspaces (list and detail), Sessions, Agents; admin Clients list, Users list,
  User detail, Sign-up requests, Audit, Signing keys, Realms, Settings, Services, Workspaces list, result and failure
  notices (as toasts; held-action Undo failures show a global danger toast even after SPA navigation).
- Built from Fire templates or parts: the client editor (`templates/form.html`); Branding (`templates/settings.html`,
  `fd-dropzone`, Tweaks); account Security (`fd-codes`, `fd-secret`), set and change password
  (`fd-secret data-mode="entry"`); workspace create, detail and close (`fd-confirm-inline`); user merge.

## Layout

Every screen follows one of Fire's page templates (`templates/` in Fire's repository). The app has one page head, one
form pattern and one list pattern; a screen never invents its own page layout.

| Template | Pattern | Screens |
|---|---|---|
| `settings.html` | Compact page head (back link on a detail page, h1, one line, primary action at the right). A key-value summary when the screen has one, then full-width cards stacked in one column, each with a title and description; actions are `fd-setting` rows (text left, a button, switch or short select at its natural width right); a value to
type is a field in a `form.fd-form`, which stops at a readable width: the label above, the input (`fd-grow`) and its
button side by side in one `fd-row data-align="end"`, the hint below (`fieldWithAction` in `screens/page-layout.ts`), and several fields
end with one `fd-form-actions`; an input never goes inside `fd-setting`; empty states sit inside their card; destructive actions come last, in a danger card, confirmed with `fd-confirm-inline` | Account Profile, Security, Apps and Remembered browsers cards on Sessions, Agents; admin User detail, Workspace detail, Settings, Branding |
| `sessions.html` | Stacked table with device, location, last activity and expiry. A single device sign-out opens a row confirmation and leaves the signed-out device visible until the next load. | Signed-in sessions card on account Sessions |
| `form.html` | One `form.fd-form[data-size="full"]` at full content width; `fd-form-section` only as its direct children, never in a grid; inputs and textareas fill the section; one `fd-form-actions` at the end | Client new and edit, Workspace create, Realm create and edit (administrators as a card below the form) |
| `api-keys.html`, `audit.html` | Page head with the primary action, a toolbar (search, filters), one table in `.fd-table-wrap > .fd-table-scroll`, row actions in the last column, the empty state inside the table area | Clients, Services, Users, Audit log, Sign-up requests, Workspaces, Signing keys (rotate in the head, revoke as a row action), Realms |
| `logs.html` | Compact account page head and one stacked table, with loading, empty and error rows in the table frame | Account Workspaces list |
| `record.html` | Compact account page head and separate bands for the roster, invitations, products and the leave action. Forms and row confirmations open inline | Account Workspace detail |

Irreversible actions on one item use `fd-confirm-row`, inside a list row or in the table detail row immediately
after the item. Recovery codes use it in their card. Machine clients, service clients and signing keys require the
item's ID in the question. Reversible row actions use the five-second hold with Undo. Leaving a workspace uses
its own typed confirmation.

Rules: a callout always has its `fd-callout-icon`; a code block is an `fd-codeblock` with its body; buttons keep their
natural width; nothing scrolls sideways at 375px. `apps/web/scripts/lint.mjs` (`fire lint --surface app --copy`),
`apps/web/scripts/contracts.test.mjs` (`checkScreenContracts` + `checkRestPathParity`), and the review gate
(`apps/web/scripts/fire-review.test.mjs`: 116 screens at 1440 and 375, light and dark, each mapped to its Fire
reference template via `follows`) must report zero errors and zero warnings, and someone looks at every picture in
`apps/web/.fire-review/index.html` before a release.

## Rules for the codebase

`AGENTS.md` and `CLAUDE.md` say: the Worker uses native ESM with no runtime dependencies and no build step; the
account and admin interface in `apps/web` is Lit and Vite, built by `npm run build`; Fire comes from
the pinned `fire-design` package and never edited.

## Checks

- Server: `npm run test:quiet` and `npm run check` (`check` also validates `web-keys.mjs` SPA key parity and runs the
  app's typecheck and `fire lint --surface app --copy` on `apps/web/src`).
- App: `npm --prefix apps/web run check` (Vite + `fire slim` build, size budgets, markup/copy/CSS lints, screen/REST
  contracts, Playwright smoke checks across all five languages, and the 116-screen `fire review` gate).
- Deploy: `npm ci`, `npm --prefix apps/web ci` and `npm run build`, then `wrangler deploy --config wrangler.local.jsonc --env …`.
