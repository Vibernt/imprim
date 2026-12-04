// Fire auth: access in the side panel, with a static signature on the sunken panel.
import { htmlResponse } from './layout.mjs';
import { breakableText, dotLogo, dotMark, escapeHtml as e } from './ui.mjs';
import { realmName } from '../branding/app-identity.mjs';
import { htmlLang, localeOf, t } from '../i18n/index.mjs';

export const safeAdminNext = value => typeof value === 'string' && !value.includes('//') && !/(?:^|\/)\.\.(?:\/|$|\?)/.test(value) &&
    /^\/admin(\/[A-Za-z0-9/_.-]*)?(\?[A-Za-z0-9=&%_.-]*)?$/.test(value) ? value : '/admin';

export const adminLoginHref = next => {
    const dest = safeAdminNext(next);
    return dest !== '/admin' ? `/admin/login?next=${encodeURIComponent(dest)}` : '/admin/login';
};

export const consoleDestination = ({ request_id, next }) =>
    !request_id && typeof next === 'string' && /^\/admin(?:\/|\?|$)/.test(next) && safeAdminNext(next) === next;

// Which realm this console manages: its own mark, or its initial in dots, with its name and host. The page itself stays
// in Imprim's look. A light logo would vanish on the dark page, so only a mark or the dark logo is used.
function managedRealm(env) {
    const { mark, logo_dark: logo } = env.REALM.branding || {}, name = realmName(env), asset = id => `/assets/brand/${e(id)}`;
    const host = `<span class="fd-mono-sm fd-muted">${breakableText(new URL(env.ISSUER).host)}</span>`;
    if (!mark && logo) return `<div class="fd-stack" data-gap="2"><img class="im-console-logo" src="${asset(logo)}" alt="${e(name)}">${host}</div>`;
    return `<div class="fd-row" data-gap="3"><span class="im-console-mark" aria-hidden="true">${mark ? `<img src="${asset(mark)}" alt="">` : dotMark(name)}</span>
<div class="fd-stack im-console-name" data-gap="0-5"><strong class="fd-h2">${breakableText(name)}</strong>${host}</div></div>`;
}

export function consolePage(env, title, body, options = {}) {
    return htmlResponse(title, `<main class="fd-page im-console"><div class="fd-frame" data-fill>
<section class="fd-band" data-pad="md" data-only="mobile">
<div class="fd-dotgrid" data-tone="accent" data-fade="bottom" aria-hidden="true"></div>${dotLogo()}</section>
<section class="fd-band" data-pad="none" data-grow><div class="fd-split" data-side="start">
<aside class="fd-panel" aria-label="${e(t(env, 'Admin console'))}"><div class="fd-band${options.turnstile ? ' im-human-band' : ''}" data-pad="lg">
<div class="fd-stack im-sign-in-card" data-gap="8">${managedRealm(env)}<div class="fd-stack" data-gap="6">${body}</div></div></div></aside>
<div class="fd-split-main fd-stack" data-gap="0" data-only="desktop">
<div class="fd-corners fd-stack fd-grow" data-gap="0">
<article class="fd-card fd-grow" data-variant="sunken" data-size="lg" aria-label="Imprim">
<div class="fd-dotgrid" data-size="lg" data-tone="accent" data-fade="bottom" aria-hidden="true"></div>
<div class="fd-grow"></div>
<div class="fd-column fd-accent-text" data-size="xs" data-align="center">${dotLogo('large')}</div>
<div class="fd-grow"></div>
<p class="fd-small fd-muted">${e(t(env, 'For administrators only. Successful sign-ins are recorded.'))}</p>
</article></div></div></div></section></div></main>`, {
        ...options, document: { brand: 'Imprim', lang: htmlLang(localeOf(env)), look: ' data-theme="dark" data-palette="graphite" data-type="geist"' }
    });
}
