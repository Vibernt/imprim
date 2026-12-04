import { t, tHtml } from '../i18n/index.mjs';
import { checkEmailState } from '../auth/check-email-state.mjs';
import { canMoveEmailRequest } from '../auth/magic-link.mjs';
import { EMAIL_LINK_ANY_BROWSER } from '../services/email/messages.mjs';
import { signInAgainHref } from './next-steps.mjs';
import { pendingRequest } from '../oidc/requests.mjs';
import { page } from './layout.mjs';
import { attrs, button, cardNote, escapeHtml, field, heading, linkButton, orDivider, result } from './ui.mjs';

import { liveSignupEnabled, signupProviderNames } from '../auth/signup-policy.mjs';
import { providerMark } from './provider-marks.mjs';
import { personMessage } from './person-messages.mjs';
import { inviteOnlyText } from './sign-in-refusal.mjs';

export const signupProviderOrigins = Object.freeze({ google: 'https://accounts.google.com', github: 'https://github.com' });

export function signupFields(env, active, error) {
    return `<div id="signup-fields"${attrs({ hidden: !active })}>${field({ id: 'workspace-name', name: 'workspace_name', type: 'text', size: 'lg',
        label: t(env, 'Workspace name'), error, hint: t(env, 'Optional. Leave blank to use a name based on your email.') })}</div>`;
}

export function signupHeading(env, active) {
    return `<div id="signup-head"${attrs({ hidden: !active })}>${heading(t(env, 'Create an account'))}</div>`;
}

export function signupButtons(env, providers, active) {
    const email = button(t(env, 'Email me a link'), { name: 'action', id: 'send-signup', type: active ? 'submit' : 'button', value: 'signup',
        variant: 'primary', size: 'lg', block: true, icon: 'mail', hidden: !active, disabled: !active });
    if (!providers.length) return email;
    // Keep the email submitter first in the form so Enter chooses it.
    const controls = providers.map(provider => {
        const label = t(env, 'Sign up with {provider}', { provider: signupProviderNames[provider] });
        return button(label, { mark: providerMark(provider), type: active ? 'submit' : 'button', variant: 'outline',
            size: 'lg', block: true, 'data-signup-provider': true, disabled: !active,
            formaction: `/v1/auth/${provider}/signup`, formmethod: 'post', formnovalidate: true });
    });
    return email + `<div id="signup-providers" class="fd-stack" data-gap="3"${attrs({ hidden: !active })}>
${orDivider(env)}${controls.join('')}</div>`;
}

export function signupFooter(env, active) {
    return `<footer class="fd-card-foot" id="signup-foot"><p class="fd-body" id="open-signup-line"${attrs({ hidden: active })}>${tHtml(env, 'New here? <0>Create an account</0>', {},
        [inner => `<button class="fd-link" id="open-signup" type="button">${inner}</button>`])}</p>
<button class="fd-link" id="close-signup" type="button"${attrs({ hidden: !active })}>${escapeHtml(t(env, 'Back to sign-in'))}</button></footer>`;
}

export async function noAccountPage(env, { client, row }, email, clearCookie) {
    const { title, text, action } = personMessage(env, 'no_account', { email });
    const href = signInAgainHref(row.id);
    return page(title, heading(title, text) +
        linkButton(action, href + '&view=signup', { variant: 'primary', size: 'lg', block: true }) +
        `<a class="fd-link" href="${escapeHtml(href)}">${escapeHtml(t(env, 'Use another address'))}</a>`,
    { client, cookies: [clearCookie] });
}

export async function checkEmailPage(request, env, id) {
    const pending = await pendingRequest(env, request, id);
    const { email, purpose } = checkEmailState(request, id || '');
    const address = email || t(env, 'this address');
    let description = email ? t(env, 'If {email} can sign in here, a link is on its way.', { email })
        : t(env, 'If this address can sign in here, a link arrives within a minute.');
    if (purpose === 'signup') description = t(env, 'If {email} can be used here, a link is on its way. Open it to finish creating your account.', { email: address });
    if (purpose === 'password') description = t(env, 'If {email} can be used here, a link is on its way. Open it to set your password.', { email: address });
    const client = pending?.client;
    const inviteNote = client?.signup_policy === 'invited' && !await liveSignupEnabled(env, client)
        ? cardNote(escapeHtml(inviteOnlyText(env))) : '';
    const instructions = canMoveEmailRequest(env, pending?.row)
        ? t(env, EMAIL_LINK_ANY_BROWSER)
        : t(env, 'Open it in this browser. The link works once and expires in 15 minutes.');
    return page(t(env, 'Check your email'), result('mail', 'accent', t(env, 'Check your email'), description) +
        inviteNote + cardNote(escapeHtml(instructions)) + `<a class="fd-link" href="${escapeHtml(signInAgainHref(id))}">${escapeHtml(t(env, 'Use a different email'))}</a>`, { client });
}

export async function pendingSignupPage(request, env, id) {
    const { client } = await pendingRequest(env, request, id);
    const title = t(env, 'Awaiting approval');
    return page(title, result('clock', 'accent', title, t(env, 'We’ll email you when your account is ready.')), { client });
}
