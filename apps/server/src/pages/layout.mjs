// Every page is built from the Fire design system (public/fire, served as static files) and wears the brand of the
// request's realm, or of the app it names. There are two layouts: a centred screen (sign-in, consent, results) here,
// and the app shell for the console and the account pages (shell.mjs). Pages carry fixed markers that withBrand fills:
// the brand's name, logo and look, the footer, and who is signed in. Every user-supplied string is escaped, so `<` can
// never reach the output from input and no marker can be forged.
import { brandingFor } from '../branding/tokens.mjs';
import { appInitial } from '../branding/app-identity.mjs';
import { lookAttributes } from '../branding/look.mjs';
import { themeCss } from '../branding/theme.mjs';
import { sha256 } from '../lib/crypto.mjs';
import { initialsOf } from '../auth/session.mjs';
import { adminRole } from '../services/admission.mjs';
import { escapeHtml, breakableText, dotLogo, dotMark, icon, result } from './ui.mjs';
import { fireLabelScript } from './fire-labels.mjs';
import { nextSteps } from './next-steps.mjs';
import { appList, listedApps } from './app-list.mjs';
import { t, localeOf, htmlLang, brandCopy } from '../i18n/index.mjs';
export { escapeHtml, icon };
const marker = name => `<!--identity:${name}-->`;
const appRoot = (lang, look = '') => `<html lang="${lang}" data-fd-surface="app"${look}>`;
// BRAND: the name. HEADER: the centred brand row. SIDE_BRAND and MARK: the shell's brand. FOOTER and SHELL_FOOTER: legal
// lines. VIEWER and INITIALS: the signed-in person's email and initials.
export const BRAND = marker('brand'), HEADER = marker('header'), HEAD = marker('head'), FOOTER = marker('footer'), SIDE_BRAND = marker('side-brand'),
    MARK = marker('mark'), SHELL_FOOTER = marker('shell-footer'), VIEWER = marker('viewer'), INITIALS = marker('initials');
// Markup only an administrator ("admin") or a platform administrator ("platform") gets; withBrand drops it for others.
export const only = (who, html) => `${marker(`if:${who}`)}${html}${marker(`end:${who}`)}`;
const POWERED_BY = marker('powered-by');
const poweredBy = `<p class="fd-screen-note"><span>${POWERED_BY}</span>${dotLogo('sm')}</p>`;
// Stopgaps for requests in docs/fire/REQUESTS.md use Imprim's im- prefix; served with a content-hash cache buster.
export const localCss = `
.im-console { --fd-panel-w: var(--fd-size-2xl); --fd-texture: 1.6; }
.im-console-mark { flex: none; display: grid; inline-size: var(--fd-space-12); block-size: var(--fd-space-12); }
.im-console-mark > :is(img, svg) { inline-size: 100%; block-size: 100%; object-fit: contain; }
.im-console-logo { inline-size: auto; block-size: var(--fd-space-12); max-inline-size: 100%; object-fit: contain; object-position: left; }
.im-console-name { min-inline-size: 0; }
.im-auth-title { font-size: var(--fd-text-h2); line-height: var(--fd-lh-h2); }
.im-legal-links { flex: none; white-space: nowrap; }
.im-auth-copy { overflow-wrap: anywhere; }
@media (max-width: 382px) {
  .im-human-band { padding-inline: var(--fd-space-1); }
  .im-human-card { padding-inline: var(--fd-space-1); }
}
@media (max-width: 599px) {
  .im-auth-title { font-size: var(--fd-text-h3); line-height: var(--fd-lh-h3); }
  .im-legal-name { flex-basis: 100%; text-align: center; }
}
`;
// Browsers keep /assets/local.css for an hour, so its link carries a hash of the rules: a release that changes them is
// picked up at once.
const localCssLink = localCss.includes('{')
    ? `<link rel="stylesheet" href="/assets/local.css?v=${[...localCss].reduce((hash, c) => Math.imul(hash ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261).toString(36)}">` : '';
// The document around either layout. formTargets: origins a form on this page redirects to after it posts. Chrome applies
// form-action to those redirects, so the logout confirmation (to the app's post-logout URI) and the agent consent (to
// its callback) name them. client: the app whose branding this page wears; otherwise the realm's.
// script: classic scripts; modules: ES modules. /imprim/head.js stays the last element of <head>, after every
// stylesheet (the brand's theme.css comes in through HEAD), so Chromium never paints without Fire's CSS.
export function htmlResponse(title, inner, { script = '', modules = [], styles = [], turnstile = false, cookies = [],
    status = 200, formTargets = [], client = null, document } = {}) {
    const formAction = ["'self'", ...new Set(formTargets.map(uri => new URL(uri).origin).filter(origin => origin !== 'null'))].join(' ');
    const headers = new Headers({
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        // Turnstile's origin is allowed only on pages that render the widget.
        'content-security-policy': `default-src 'self'; script-src 'self'${turnstile ? ' https://challenges.cloudflare.com' : ''}; frame-src ${turnstile ? 'https://challenges.cloudflare.com' : "'none'"}; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
        'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff'
    });
    for (const cookie of cookies) headers.append('set-cookie', cookie);
    const scripts = [script].flat().filter(Boolean).map(src => `<script src="${escapeHtml(src)}" defer></script>`).join('') +
        modules.map(src => `<script type="module" src="${escapeHtml(src)}"></script>`).join('');
    const styleLinks = styles.map(href => `<link rel="stylesheet" href="${escapeHtml(href)}">`).join('');
    return new Response(`<!doctype html>${document ? appRoot(document.lang, document.look) : appRoot('en')}<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${client?.id && /^[A-Za-z0-9_-]{1,200}$/.test(client.id) ? marker(`client:${client.id}`) : ''}<title>${escapeHtml(title)} · ${document ? escapeHtml(document.brand) : BRAND}</title><link rel="stylesheet" href="/fire/fire.css">${localCssLink}${styleLinks}${document ? '' : HEAD}<script src="/imprim/head.js"></script></head>
<body>${inner}${turnstile ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' : ''}${scripts}</body></html>`, { status, headers });
}
// The centred screen (Fire's fd-screen): the brand, one card, "Powered by", then the legal footer. `size` is sm or md.
export function page(title, body, { size = 'sm', ...options } = {}) {
    return htmlResponse(title, `<main class="fd-page"><div class="fd-frame" data-fill>
<section class="fd-band${options.turnstile ? ' im-human-band' : ''}" data-pad="lg" data-grow data-align="center"><div class="fd-dotgrid" data-fade="radial" aria-hidden="true"></div>
<div class="fd-screen fd-rise"${size === 'md' ? ' data-size="md"' : ''}>${HEADER}
<div class="fd-corners"><article class="fd-card im-sign-in-card${options.turnstile ? ' im-human-card' : ''}" data-size="lg">${body}</article></div>
${poweredBy}</div></section>
${FOOTER}</div></main>`, options);
}
// A signed-out visit to the account or second-factor pages. People sign in through an app, which leaves a session
// this page can use, and the realm's apps with a sign-in page are offered.
export async function signedOutPage(env, { forRequest = false } = {}) {
    const client = forRequest && env.SIGN_IN?.app ? { id: env.SIGN_IN.app } : null;
    const apps = client ? [] : await listedApps(env);
    const actions = client ? await nextSteps(env) : appList(env, apps);
    const title = t(env, 'Your account');
    const description = client ? t(env, 'Sign in to continue.') : apps.length ? t(env, 'Sign in to one of these apps to open it.')
        : t(env, 'Open the app you use and sign in from there.');
    return page(title, result('lock', 'neutral', title, description) + actions, { status: 401, client });
}
// Fills the markers for the request's realm and, if the page names one, its app: look, name, logo (with a dark variant)
// or the brand's initial in dots, favicon, brand stylesheet and footer; then the signed-in person, and the parts only
// administrators see. Everything inserted is escaped or an asset id.
export async function withBrand(response, env, { localOnly = false } = {}) {
    if (!response.headers.get('content-type')?.startsWith('text/html')) return response;
    let html = await response.text();
    if (!html.includes(HEAD)) return new Response(html, { status: response.status, headers: response.headers });
    const clientId = /<!--identity:client:([A-Za-z0-9_-]{1,200})-->/.exec(html)?.[1];
    const client = clientId && env.REALM && !localOnly ? await env.DB.prepare('SELECT id,branding FROM clients WHERE id=? AND realm_id=?').bind(clientId, env.REALM.id).first() : null;
    const b = await brandingFor(env, client);
    const footerCopy = brandCopy(env, b, 'footer');
    const plainName = b.name || env.REALM?.display_name || 'Identity', name = escapeHtml(plainName), asset = id => `/assets/brand/${id}`;
    const mark = b.mark ? `<img src="${asset(b.mark)}" alt="">` : dotMark(client ? appInitial(env, plainName) : plainName);
    const markAndName = `<span class="fd-brand-mark">${mark}</span><span class="fd-brand-name">${breakableText(plainName)}</span>`;
    const theme = b.look?.theme ?? 'system';
    const logo = theme === 'dark'
        ? (b.logo_dark || b.logo_light ? `<img class="fd-brand-logo" src="${asset(b.logo_dark || b.logo_light)}" alt="${name}">` : '')
        : theme === 'light'
            ? (b.logo_light ? `<img class="fd-brand-logo" src="${asset(b.logo_light)}" alt="${name}">` : '')
            : (b.logo_light ? `<picture>${b.logo_dark ? `<source srcset="${asset(b.logo_dark)}" media="(prefers-color-scheme: dark)">` : ''}<img class="fd-brand-logo" src="${asset(b.logo_light)}" alt="${name}"></picture>` : '');
    const header = `<div class="fd-brand">${logo || markAndName}</div>`;
    const links = [b.privacy_url && `<a class="fd-link" href="${escapeHtml(b.privacy_url)}">${escapeHtml(t(env, 'Privacy'))}</a>`, b.terms_url && `<a class="fd-link" href="${escapeHtml(b.terms_url)}">${escapeHtml(t(env, 'Terms'))}</a>`,
        b.support_url ? `<a class="fd-link" href="${escapeHtml(b.support_url)}">${escapeHtml(t(env, 'Help'))}</a>` : b.support_email && `<a class="fd-link" href="mailto:${escapeHtml(b.support_email)}">${escapeHtml(t(env, 'Help'))}</a>`].filter(Boolean);
    const notes = [b.legal_name && `<span>© ${escapeHtml(b.legal_name)}</span>`, footerCopy && `<span>${escapeHtml(footerCopy)}</span>`].filter(Boolean);
    const legal = [...notes, ...links].join('');
    const footer = legal ? `<footer class="fd-band" data-pad="sm"><div class="fd-row fd-small fd-muted" data-justify="center" data-wrap data-gap="4">${notes.length ? `<div class="fd-row im-legal-name" data-justify="center" data-wrap data-gap="2">${notes.join('')}</div>` : ''}${links.length ? `<nav class="fd-row im-legal-links" data-gap="3">${links.join('')}</nav>` : ''}</div></footer>` : '';
    const shellFooter = `<footer class="fd-band" data-pad="sm"><div class="fd-row fd-small fd-muted" data-justify="between" data-wrap data-gap="4"><div class="fd-row" data-wrap data-gap="4">${legal}</div>${poweredBy}</div></footer>`;
    const themeVersion = (await sha256(themeCss(b))).slice(0, 16);
    const themeQuery = client ? `?client=${encodeURIComponent(client.id)}&v=${themeVersion}` : `?v=${themeVersion}`;
    const head = `<link rel="stylesheet" href="/assets/theme.css${themeQuery}">${b.mark ? `<link rel="icon" href="${asset(b.mark)}">` : ''}`;
    const email = env.SEEN?.email || '', viewer = escapeHtml(email), initials = escapeHtml(initialsOf(email));
    // The role is looked up only for a page that has administrator-only parts.
    const role = html.includes('<!--identity:if:') && email ? env.SEEN.role ?? await adminRole(env, email) : null;
    const allowed = { admin: Boolean(role), platform: role === 'platform' };
    const open = appRoot(htmlLang(localeOf(env), b.locale), lookAttributes(b.look));
    // Replacements are functions, so `$&`, `$'` or `$\`` in a brand's text is inserted as text, never as a pattern.
    html = html.replace(/<!--identity:client:[A-Za-z0-9_-]{1,200}-->/, '').replace(appRoot('en'), () => open)
        .replace(/<!--identity:if:(admin|platform)-->([\s\S]*?)<!--identity:end:\1-->/g, (_, who, inner) => allowed[who] ? inner : '')
        .replaceAll(BRAND, () => name).replace(HEAD, () => head + fireLabelScript(env)).replace(HEADER, () => header).replace(FOOTER, () => footer)
        .replaceAll(SIDE_BRAND, () => markAndName).replaceAll(MARK, () => mark).replace(SHELL_FOOTER, () => shellFooter)
        .replaceAll(VIEWER, () => viewer).replaceAll(INITIALS, () => initials).replaceAll(POWERED_BY, () => escapeHtml(t(env, 'Powered by')));
    return new Response(html, { status: response.status, headers: response.headers });
}
