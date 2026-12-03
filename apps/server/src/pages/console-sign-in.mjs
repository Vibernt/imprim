import { BROWSER_COOKIE, cookie, cookies } from '../auth/session.mjs';
import { randomToken } from '../lib/crypto.mjs';
import { tokenShape } from '../lib/http.mjs';
import { msg, t, translate, useConsoleLocale } from '../i18n/index.mjs';
import { consolePage } from './console-layout.mjs';
import { breakableText, escapeHtml, button, callout, cardNote, field, heading, linkButton, result } from './ui.mjs';
import { checkEmailState } from '../auth/check-email-state.mjs';
import { emailLinkConfirmation, confirmationScript } from './email-link-confirmation.mjs';
import { personMessage } from './person-messages.mjs';
import { browserFeedback, hostedScriptPath } from './browser-feedback.mjs';
import { showSignInRefusal } from './sign-in-refusal.mjs';

export function consoleLogin(request, env, { message, reason, status = 200 } = {}) {
    const saved = cookies(request)[BROWSER_COOKIE];
    const browser = tokenShape(saved) ? saved : randomToken();
    const realm = env.REALM.display_name, title = t(env, 'Admin console');
    const turnstile = Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET);
    return consolePage(env, title, `<section class="fd-stack" data-gap="6" id="request">
<div class="fd-stack" data-gap="2">${heading(title, t(env, 'Sign in to manage {realm}.', { realm }))}
<p class="fd-mono-sm fd-muted">${breakableText(new URL(env.ISSUER).host)}</p></div>
<form class="fd-stack" data-gap="4" id="console-email" method="post" action="/admin/login">
${message && reason !== 'email' ? callout('', message.text, { tone: 'danger' }) : ''}
${field({ id: 'email', label: t(env, 'Email'), type: 'email', name: 'email', size: 'lg', autocomplete: 'email', maxlength: 254, required: true,
    placeholder: t(env, 'you@example.com'), error: reason === 'email' ? message.text : undefined })}
${turnstile ? `<div class="cf-turnstile" data-size="flexible" data-theme="dark" data-sitekey="${escapeHtml(env.TURNSTILE_SITE_KEY)}" data-action="sign_in"></div>` : ''}
${button(t(env, 'Email me a link'), { id: 'console-send', variant: 'primary', size: 'lg', block: true })}</form>
${cardNote(`${breakableText(t(env, 'Not an administrator?'))} <a class="fd-link" href="/login">${breakableText(t(env, 'Go to sign-in'))}</a>`)}
</section>${emailLinkConfirmation(env, '/admin/login')}`,
    { status, turnstile, cookies: [cookie(BROWSER_COOKIE, browser, 1800)], script: hostedScriptPath(env, '/assets/console-sign-in.js') });
}

export function consoleCheckEmail(request, env) {
    useConsoleLocale(env);
    const title = t(env, 'Check your email'), { email } = checkEmailState(request, '');
    return consolePage(env, title, result('mail', 'accent', title, email
        ? t(env, 'If {email} can sign in here, a link is on its way.', { email })
        : t(env, 'If this address can sign in here, a link arrives within a minute.')) +
        cardNote(breakableText(t(env, 'Open it in this browser. The link works once and expires in 15 minutes.'))) +
        `<a class="fd-link" href="/admin/login">${escapeHtml(t(env, 'Use a different email'))}</a>`);
}

export function consoleError(env, { title, text, action }, status) {
    const shown = title || t(env, 'That didn’t work');
    return consolePage(env, shown, heading(shown, text) +
        linkButton(action || t(env, 'Try again'), '/admin/login', { variant: 'primary', block: true }), { status });
}

const sending = msg('Sending…'), send = msg('Email me a link');
export const consoleSignInScriptFor = locale => `(()=>{
${showSignInRefusal}
${browserFeedback(locale)}
${confirmationScript(locale, true)}
const form=document.getElementById('console-email');
const email=form.elements.namedItem('email');
email.addEventListener('invalid',event=>{
 event.preventDefault();fieldError(email,${JSON.stringify(personMessage({ I18N: { locale } }, 'email').text)});
});
form.addEventListener('submit',event=>{
 if(form.getAttribute('aria-busy')==='true'){event.preventDefault();return;}
 form.setAttribute('aria-busy','true');
 const button=document.getElementById('console-send');
 button.disabled=true;button.firstElementChild.textContent=${JSON.stringify(translate(locale, sending))};
});
window.addEventListener('pageshow',event=>{
 if(!event.persisted)return;
 form.removeAttribute('aria-busy');
 const button=document.getElementById('console-send');
 button.disabled=false;button.firstElementChild.textContent=${JSON.stringify(translate(locale, send))};
});
})();`;
