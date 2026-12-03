// Fire auth: access in the side panel, with a static signature on the sunken panel.
import { htmlResponse } from './layout.mjs';
import { dotLogo, escapeHtml as e } from './ui.mjs';
import { htmlLang, localeOf, t } from '../i18n/index.mjs';

export const consoleDestination = ({ request_id, next }) =>
    !request_id && typeof next === 'string' && /^\/admin(?:\/|\?|$)/.test(next);

export function consolePage(env, title, body, options = {}) {
    return htmlResponse(title, `<main class="fd-page im-console"><div class="fd-frame" data-fill>
<section class="fd-band" data-pad="md" data-only="mobile">
<div class="fd-dotgrid" data-tone="accent" data-fade="bottom" aria-hidden="true"></div>${dotLogo()}</section>
<section class="fd-band" data-pad="none" data-grow><div class="fd-split" data-side="start">
<aside class="fd-panel" aria-label="${e(t(env, 'Admin console'))}"><div class="fd-band${options.turnstile ? ' im-human-band' : ''}" data-pad="lg">
<div class="fd-stack im-sign-in-card" data-gap="6">${body}</div></div></aside>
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
