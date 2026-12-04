import { signInSettings } from '../oidc/sign-in-methods.mjs';
import { page, escapeHtml } from './layout.mjs';
import { attrs, field, button, callout, heading, orDivider as or, messageBox } from './ui.mjs';
import { brandingFor } from '../branding/tokens.mjs';
import { t, brandCopy, useLocale } from '../i18n/index.mjs';
import { cookies, cookie, BROWSER_COOKIE } from '../auth/session.mjs';
import { randomToken } from '../lib/crypto.mjs';
import { tokenShape } from '../lib/http.mjs';
import { signupFields, signupHeading, signupButtons, signupFooter, signupProviderOrigins } from './signup.mjs';
import { pendingRequest } from '../oidc/requests.mjs';
import { liveSignupEnabled } from '../auth/signup-policy.mjs';
import { AppError } from '../lib/errors.mjs';
import { providerMark } from './provider-marks.mjs';
import { realmEntry } from './realm-entry.mjs';
import { inviteOnlyText, showSignInRefusal } from './sign-in-refusal.mjs';
import { anyBrowserLinks, emailLinkBrand } from '../auth/magic-link.mjs';
import { confirmationScript, emailLinkConfirmation, emailLinkScriptPath, foreignEmailLinkPage } from './email-link-confirmation.mjs';
import { browserFeedback, hostedScriptPath } from './browser-feedback.mjs';
import { formScript } from './sign-in-form-script.mjs';
import { signInAgainHref } from './next-steps.mjs';
import { refusalPage } from './refusal-page.mjs';
const challengeConfigured = env => Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET);
// One form serves email links and passwords: the button pressed chooses the action (see signInScript).
function emailForm(env, requestId, { link, password, signup, active, providers, fieldError, emailError, passwordError, emailValue }) {
    const submitState = active ? { type: 'button', disabled: true } : {};
    const passwordField = password ? field({ id: 'password', label: t(env, 'Password'), type: 'password', name: 'password', disabled: active, size: 'lg', autocomplete: 'current-password', maxlength: 1024, error: passwordError,
        labelAction: `<button class="fd-link" id="set-password" type="button"${attrs({ disabled: active })}>${escapeHtml(t(env, 'Forgot password?'))}</button>` }) : '';
    const signInButtons = `${password ? button(t(env, 'Sign in'), { ...submitState, name: 'action', id: 'password-sign-in', value: 'password', variant: 'primary', size: 'lg', block: true }) : ''}
${link ? button(t(env, 'Email me a link'), { ...submitState, name: 'action', id: 'send-link', value: 'link', variant: password ? 'outline' : 'primary', size: 'lg', block: true, icon: 'mail' }) : ''}`;
    return `<form class="fd-stack" data-gap="4" id="email-form" method="post" action="/login"><input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
${field({ id: 'email', label: t(env, 'Email'), type: 'email', name: 'email', value: emailValue || undefined, size: 'lg', autocomplete: password ? 'username' : 'email', required: true, maxlength: 254, placeholder: t(env, 'you@example.com'), error: emailError })}
${signup && password ? `<div data-sign-in-only${attrs({ hidden: active })}>${passwordField}</div>` : passwordField}
${signup ? signupFields(env, active, fieldError) : ''}${challengeConfigured(env) ? `<div class="cf-turnstile" data-size="flexible" data-sitekey="${escapeHtml(env.TURNSTILE_SITE_KEY)}" data-action="sign_in"></div>` : ''}
${signup ? `<div id="sign-in-actions" class="fd-stack" data-gap="4" data-sign-in-only${attrs({ hidden: active })}>${signInButtons}</div>${signupButtons(env, providers, active)}` : signInButtons}</form>`;
}
const isInviteOnly = (client, signup) => client?.signup_policy === 'invited' && !signup
    && JSON.parse(client.allowed_domains || '[]').length === 0;
export async function signInPage(env, requestId = '', responseCookies = [], client = null,
    { signup = false, signupView = false, notice = '', status = 200, fieldError, emailError, passwordError, emailValue, errorBanner, inviteOnly = isInviteOnly(client, signup) } = {}) {
    useLocale(env, { client });
    const branding = await brandingFor(env, client);
    const methods = client ? signInSettings(client).methods : ['email'];
    const active = signup && signupView;
    const providers = signup ? methods.filter(method => Object.hasOwn(signupProviderOrigins, method)) : [];
    const email = methods.includes('email'), password = methods.includes('password');
    const providerLink = (href, label, kind) => `<a class="fd-btn" data-variant="outline" data-size="lg" data-block href="${href}"${attrs({ hidden: active })}>${providerMark(kind)}<span>${escapeHtml(label)}</span></a>`;
    const controls = methods.filter(method => method !== 'password' || !email).map(method => ['email', 'password'].includes(method) ? emailForm(env, requestId, { link: email, password, signup, active, providers, fieldError, emailError, passwordError, emailValue })
        : method === 'passkey' ? button(t(env, 'Sign in with a passkey'), { id: 'passkey-sign-in', type: 'button', hidden: active, 'data-request-id': requestId, variant: 'outline', size: 'lg', block: true, icon: 'key-round' })
        : ['github', 'google'].includes(method) ? providerLink(`/v1/auth/${method}/start?request_id=${encodeURIComponent(requestId)}`, t(env, 'Sign in with {provider}', { provider: method === 'github' ? 'GitHub' : 'Google' }), method)
        : env.PROVIDERS?.[method] ? providerLink(`/v1/auth/provider/${method}/start?request_id=${encodeURIComponent(requestId)}`, t(env, 'Sign in with {provider}', { provider: env.PROVIDERS[method].name || method }), env.PROVIDERS[method].type) : '').filter(Boolean);
    // In the app's order; "or" separates the email form from the buttons around it.
    const divider = or(env, active), ordered = controls.flatMap((c, i) => c.startsWith('<form') ? [...(i > 0 ? [divider] : []), c, ...(i < controls.length - 1 ? [divider] : [])] : [c]);
    const title = brandCopy(env, branding, 'sign_in_heading') || t(env, 'Sign in');
    const help = brandCopy(env, branding, 'sign_in_help');
    const inviteNote = inviteOnly ? inviteOnlyText(env) : '';
    const confirm = emailLinkConfirmation(env, requestId ? signInAgainHref(requestId) : '/login');
    const script = hostedScriptPath(env, anyBrowserLinks(env) ? emailLinkScriptPath : '/assets/sign-in.js');
    return page(title, heading(title, help || inviteNote, { id: 'sign-in-head', hidden: active }) +
        (signup ? signupHeading(env, active) : '') + (notice ? callout('', notice, { tone: 'info', role: 'status' }) : '') +
        (errorBanner ? messageBox(errorBanner.title || '', errorBanner.text) : messageBox()) + `<section id="request" class="fd-stack" data-gap="3" data-request-id="${escapeHtml(requestId)}"${attrs({ 'data-resume-href': notice ? signInAgainHref(requestId) + (active ? '&view=signup' : '') : undefined })}>${ordered.join('\n')}</section>` +
        confirm + (signup ? signupFooter(env, active) : ''),
    { client, status, cookies: responseCookies, formTargets: providers.map(method => signupProviderOrigins[method]),
        script: methods.includes('passkey') ? [script, hostedScriptPath(env, '/assets/passkey.js')] : script,
        turnstile: (email || password) && challengeConfigured(env) });

}
// A live browser-bound request reopens the app form. A movable foreign request can show link confirmation.
export async function loginPage(request, env, url) {
    const existing = cookies(request)[BROWSER_COOKIE], browser = tokenShape(existing) ? existing : randomToken();
    const responseCookies = [cookie(BROWSER_COOKIE, browser, 1800)];
    const id = url.searchParams.get('request_id');
    let refusal;
    if (id && (tokenShape(existing) || tokenShape(id))) {
        try {
            const { row, client } = await pendingRequest(env, request, id);
            const liveSignup = await liveSignupEnabled(env, client);
            return signInPage(env, row.id, responseCookies, client, {
                signup: !row.agent_client_id && liveSignup, inviteOnly: isInviteOnly(client, liveSignup),
                signupView: url.searchParams.get('view') === 'signup'
            });
        } catch (error) {
            if (!(error instanceof AppError) || error.status >= 500) throw error;
            refusal = error;
        }
    }
    const brand = await emailLinkBrand(env, id);
    if (brand) return foreignEmailLinkPage(env, brand, responseCookies);
    if (refusal && tokenShape(id)) {
        // A foreign request that cannot move has never identified its app on /login.
        const display = ['other_browser', 'cookies'].includes(refusal.reason) ? { ...env, SIGN_IN: null } : env;
        return refusalPage(display, new AppError(200, refusal.code, refusal.msgid, refusal.vars, refusal.reason),
            '/login', { cookies: responseCookies });
    }
    return realmEntry(env, { cookies: responseCookies });
}
export const signInScriptFor = locale => `(()=>{
${showSignInRefusal}
${browserFeedback(locale)}
${confirmationScript(locale)}
${formScript(locale)}
})();`;

export const signInScript = signInScriptFor('en');
