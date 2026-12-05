# Fire in Imprim

Every Imprim page uses **Fire v0.19.3** (commit `9876d57`), MIT, from the pinned package
`"fire-design": "github:vidhatanand/firedesign#v0.19.3"` (root and `apps/web` `package.json`).
`scripts/build-fire.mjs` copies its CSS, ES modules and other static assets into `apps/server/public/fire/`,
the generated directory served by Workers Static Assets. The package includes SIL OFL notices for the fonts
and the ISC notice for the Lucide icons.

| Read | For |
|---|---|
| [AGENT-RULES.md](AGENT-RULES.md) | The rules an AI agent follows when it builds an interface with Fire; it names the files below |
| [GUIDE.md](GUIDE.md) | Building screens: layout, components, theming, what to do when Fire lacks something |
| [WRITING.md](WRITING.md) | Every word on a screen: labels, buttons, hints, errors, empty states |
| [VOCABULARY.md](VOCABULARY.md) | The common classes and attributes organized by component |
| [CLASSES.md](CLASSES.md) | The complete generated class and attribute reference |
| [REQUESTS.md](REQUESTS.md) | Gaps found in Fire while building Imprim, and what shipped for each |

How Imprim uses it:

- **Account and admin console (`apps/web/`):** built as one Lit single-page app on `fire-design/app-shell`
  (`createFireLight<T>`, `fire-design/app-shell/css`, `iconMode: 'svg'`, `readCookie`) and bundled with `fire slim`
  into `apps/server/public/ui/`. Only the admin Branding route loads Fire's Tweaks panel.
- **Hosted sign-in, consent and continuation pages (`apps/server/src/pages/`):** rendered on the server with
  `pages/ui.mjs` (every text escaped). Realm and app sign-in, consent and results use the centred `auth-centered`
  layout (`pages/layout.mjs`). Administrator sign-in and its second-factor steps use the fixed-dark split `auth` layout
  (`pages/console-layout.mjs`). Server-rendered mid-flow account pages (`/account/password`, `/account/mfa`,
  `/account/email/confirm`) and legacy admin form responses use `pages/shell.mjs` (`/imprim/shell.js`).
- Sign-in and consent screens load no Fire JavaScript. A screen with a 6-digit code loads `/imprim/forms.js` (Fire's
  forms module); each control works as an ordinary input without JavaScript.
- A brand's **look** is Fire's tweak state (palette, tone, type set, density, corners, lines, text size, contrast,
  motion, texture, surfaces including `glass`, elevation, controls, headings, imagery, signature and theme).
  `apps/server/src/branding/look.mjs` applies it as `<html>` attributes plus `/assets/theme.css?v=…`, using Fire's
  palette engine (`fire-design/fire/js/palettes.js`) and `expandTheme` (`fire-design/fire/js/theme.js`), matching the
  Tweaks panel in the browser.
- Pages declare `data-fd-surface="app"`. The page's catalogue supplies Fire's runtime labels in inert JSON in the
  document head. The Content Security Policy allows same-origin scripts and styles. Stopgap classes and tokens use
  the `im-` prefix. Request variants in [REQUESTS.md](REQUESTS.md).

- The README's graphics (`docs/assets/diagrams/`) are drawn in Fire too, by `scripts/diagrams.mjs`: Fire's
  neutrals and ember accent, hairlines, mono eyebrows, the dot grid and corner marks, Geist embedded so GitHub
  shows it, and Imprim's dot-matrix wordmark and numerals (`dotMatrix` in `pages/dots.mjs`). Run
  `node scripts/diagrams.mjs` after changing them, or after a Fire release changes those tokens.

**Upgrading Fire.** Change the tag in the root and `apps/web` `package.json` and run `npm install` in both. Copy `GUIDE.md`, `WRITING.md`,
and `AGENT-RULES.md` from the package and `CLASSES.md` and `VOCABULARY.md` from its `docs/_ref/`.
Record the release here and in [WEB.md](../WEB.md). Run `npm run test:quiet`, `npm run check`, and
`npm --prefix apps/web run check` (slim build, budgets, `fire lint --copy`, contracts, Playwright smoke tests, and the
116-screen `fire review` gate) to regenerate assets and verify the upgrade. Review `apps/web/.fire-review/index.html`
in light and dark at desktop and phone widths.

| Fire | In Imprim since | What changed for Imprim |
|---|---|---|
| 0.19.3 | 2026-12-05.2 | Completes `#48` across `fire-design/app-shell` (typed subpath exports, generic `createFireLight<T>`, wildcard & hybrid SSR/SPA router options, post-navigation hooks, `keepalive`/`parseError`/`onAuthError`/auto `__Host-` CSRF/`responseType: 'text'` in `api`, `iconMode: 'svg'` & delayed skeletons in `chrome`/`screen`, `allow` & template-literal parity in `testing`) plus `#49` `fd-graph` edge visibility, `data.css` `[data-stack-only]` flex/grid preservation, and zero audit warnings. `apps/web` switches to cast-free `fire-design/app-shell/screen` (`createFireLight<T>`), `fire-design/app-shell/chrome` (`iconMode: 'svg'`), `fire-design/app-shell/api` (`readCookie`), and declarative `allow` + parameterized template-literal REST parity in `contracts.test.mjs`. |
| 0.19.1 | 2026-12-05.1 | Adds standalone `themeToCss({ standalone: true })` (`#30`), starter export mount contract (`#31`), CSP-safe `data-fd-preload` (`#32`), `0.19.0` code-intelligence primitives and `0.18.1` `.fd-select::picker-icon` / subnav focus / `palettes.format()` fixes, plus `fire-design/app-shell` (`packages/fire-app-shell`). `apps/web` adopts `createFireLight` (`fire-design/app-shell`), `fire-design/app-shell/css`, and `fire-design/app-shell/testing` (`checkScreenContracts`, `checkRestPathParity`), while keeping custom `router.ts`, `api.ts`, `AccountScreen`/`AdminScreen`, and classic `boot.js`/`head.js` pre-paint guards for Imprim's 5-locale i18n, OAuth error/MFA redirects, `keepalive` held actions, and JS-off auth continuations. |
| 0.18.0 | 2026-12-05 | Adds the frosted glass surface dial (`data-surfaces="glass"`), the `Glass` toggle in Tweaks, and the tenth named look (`frost`), plus mobile `.fd-workbench` and narrow docs-specimen fixes. Imprim's Branding look engine and Tweaks panel inherit `surfaces: "glass"` and `frost` automatically from `fire-design/fire/js/theme.js`. Drop-in minor release; rebuilt static and slim assets, zero markup changes in Imprim. |
| 0.17.3 | 2026-12-04.1 | Slim-build tree-shaking fix in Fire's `agent.js` so apps using `chat`/`agent` without `fd-workbench`/`fd-trace` drop ~8.8 kB of unused CSS. Drop-in patch release; rebuilt slim assets, zero markup changes in Imprim. |
| 0.17.2 | 2026-12-04 | Fire added AI-native and marketing-site primitives, `lint-markup --copy` anti-slop copy checks, side-by-side `follows` reference gallery comparisons, and new review checks (`heading-skip`, `focus-clipped`, `touch-target`, unlabeled/generic controls, hover-only actions). Imprim enables `--copy` in `apps/web/scripts/lint.mjs`, maps every reviewed route to its reference template via `follows` in `apps/web/scripts/fire-review.test.mjs`, and fixes the `heading-skip` warning on `/account/apps` plus icon, disabled-reason, checkbox, filter-chevron, skip-link, forced-theme logo and favicon conformance issues. |
| 0.16.0 | 2026-12-02 | Fire added `fd-tree`, `fd-player`, `fd-source-time`, a static docs page and the decision's "changed" state. Imprim uses none yet; it translates their new labels (`decision.*`, `player.*`, `sources.play-from`). Nothing else to change. |
| 0.15.1 | 2026-12-01 | Row confirmations stay in view in tables that scroll sideways; a cell marked `data-stack="hide"` disappears when the table stacks (Imprim hides only the client id, which its title cell repeats); doc frames grow to fit. Nothing to change in Imprim. |
| 0.15.0 | 2026-12-01 | Disabled buttons, inline link icons, stacked tables rendered after load and queue empty states are fixed in Fire. Imprim translates the new `link.new-tab` label, puts Branding's link icons after the text, and rebuilds the account Sessions card on Fire's new Devices and sessions screen (`templates/sessions.html`) with sign-out confirmed in the row. |
| 0.14.1 | 2026-11-28 | The logo field previews the chosen file as a `data:` URL, so it works under Imprim's `img-src 'self' data:`. Branding's logo uploads now use Fire's logo field. |
| 0.14.0 | 2026-11-27 | Fire added `fd-confirm-row`, and Imprim adopted it for every in-row confirmation. No other changes. |
| 0.13.2 | 2026-11-27 | Skeletons are stronger and wait 160 ms before they show; opening a modal no longer moves a page without a scroll bar; a stacked table's expandable rows open on a phone. The package now holds the reference screens, docs pages and pictures, and the `fire` skill leads with them; `AGENT-RULES.md` asks every screen to name the reference screen it follows. Fire proposals are now public issues (`fire propose`): Imprim's agents write them and show the maintainer, who decides what is filed. Nothing to change in Imprim's markup or scripts (it imports `fire-design`, not `fire-design/elements`). |
| 0.12.4 | 2026-11-24 | A person's reduced-motion setting wins over every look: `fire/tokens.css` keeps `--fd-motion` at 0 (and the press scale at 1) with `!important`, above the brand's `theme.css`. Nothing to change in Imprim; a smoke test holds it. The logo field fix does not touch Imprim (no `fd-logo`). |
| 0.12.3 | 2026-11-24 | `boot.js`, or another classic script, goes after every stylesheet in `<head>`, or Chromium can paint buttons link blue for 160 ms. Server pages end `<head>` with Imprim's own `/imprim/head.js` (sign-in pages load no Fire JavaScript); the console's build moves `boot.js` last (`bootLast`) and the Worker puts the brand's `theme.css` in front of it. 0.12.2 changed only `render-equal`. |
| 0.12.1 | 2026-11-20 | No change to Fire's styles or behaviour since 0.10.2. 0.11.0 took the Facet adapter out of Fire; 0.12.0 changed `render-equal` (Imprim does not run it) and Fire's starters; 0.12.1 changed the rules for agents: templates are references, never starters, and a component Fire lacks is built to Fire's standard and proposed internally, in `REQUESTS.md`. |
| 0.10.2 | 2026-11-20 | Lint and review refuse a field inside a settings row (`wrong-parent`); review refuses a text field wider than 768 px outside a full-width form (`wide-field`). Imprim already passed both. |
| 0.10.1 | 2026-11-19 | Fixes in the review gate and the fieldset reset; one layout system across the account and admin screens. |
| 0.10.0 | 2026-11-19 | Fieldset reset, quiet route focus, structural markup lint and a browser review gate. |
| 0.9.0 | 2026-11-19 | Vendored package, translated control labels, updated palette tokens and new Tweaks settings. |
| 0.5.0 | 2026-11-17 | No Fire module writes a `style` attribute any more, so every component works under Imprim's policy. Tweaks starts from the page's own palette and type set. Also new, not used yet: a pipeline graph, a day strip, a secret entry field. |
| 0.4.0 | 2026-11-15 | The form controls the console uses: lists, names with values, code fields, form sections, radio choices. |
