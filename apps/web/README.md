# Imprim account and admin interface

This app uses Fire 0.19.3, Lit light DOM (`fire-design/app-shell`), Vite and TypeScript. [The Web specification](../../docs/WEB.md) defines the interface and API conventions.

## Screens and routing

The Worker's [`WEB_PATHS`](../server/src/web/serve.mjs) serves the Lit shell for all Account and Admin console HTML
routes:

- **Account:** Profile (`/account`), Apps (`/account/apps`), Workspaces (`/account/workspaces`,
  `/account/workspaces/:id`), Security (`/account/security`), Sessions (`/account/sessions`), and Agents
  (`/account/agents`).
- **Admin console:** Overview (`/admin`), Clients (`/admin/clients`, `/admin/clients/new`, `/admin/clients/:id`),
  Services (`/admin/services`), Users (`/admin/users`, `/admin/users/:id`, `/admin/users/:id/merge`), Audit
  (`/admin/audit`), Sign-up requests (`/admin/signups`), Workspaces (`/admin/workspaces`, `/admin/workspaces/:id`,
  `/admin/workspaces/:id/close`), Branding (`/admin/branding`), Settings (`/admin/settings`), Keys (`/admin/keys`),
  and Realms (`/admin/realms`, platform admins).
- **Server-rendered documents:** Sign-in continuations and standalone previews stay server-rendered: `/mfa`,
  `/account/mfa`, `/account/password`, `/account/email/confirm`, `/admin/branding/preview`, and
  `/admin/branding/email-preview` (linked with `data-im-document` where needed for full document navigation).

Key conventions:

- `GET /v1/me` supplies the role, locale, realm (`realmName`) and session summary (`fresh_until`, `mfa`, `admin_ready`).
- Account endpoints live under `/v1/account/*` and admin endpoints under `/admin/api/*`; all mutations use JSON and the
  session's CSRF cookie (`readCookie` from `fire-design/app-shell/api`).
- `t()` and `tPlural()` take literal English message IDs backed by the trimmed SPA bundle (`/v1/i18n/<locale>.json`,
  validated by `npm run check`). Admin screens use English.
- Screens extend `createFireLight<T>` from `fire-design/app-shell/screen` (with `iconMode: 'svg'` shell chrome) and are
  loaded from the route table. Render Fire markup through Lit's `html` templates so `fire lint`, `fire slim`, and the
  116-screen `fire review` browser gate can verify every screen.

## Build and verify

From the repository root:

```sh
npm ci --prefix apps/web
npm run build
npm --prefix apps/web run typecheck
npm --prefix apps/web run check
```

The root build copies the Worker assets into `apps/server/public/fire` and `apps/server/public/ui`. Vite keeps the default Fire look in the build. The Worker injects the realm's look and labels into the HTML on each request.

The app check builds, verifies Fire slim output, enforces size budgets, runs markup and CSS lints, and launches Playwright Chromium against the production build and the SQLite-backed Worker harness. Chromium must be installed and the test process must be able to start it and bind a loopback port. The root server tests run without an app install or build.
