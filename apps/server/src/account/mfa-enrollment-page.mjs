import { hostedScriptPath } from '../pages/browser-feedback.mjs';
import { brandingFor } from '../branding/tokens.mjs';
import { t } from '../i18n/index.mjs';
import { page } from '../pages/layout.mjs';
import { consolePage } from '../pages/console-layout.mjs';
import { FORMS_MODULE } from '../pages/forms.mjs';
import { accountLine, button, cardNote, escapeHtml as e, field, heading, hidden, messageBox, recoveryCodes } from '../pages/ui.mjs';

export async function enrollmentPage(env, session, values, overviewHref) {
    const app = values.client ? (await brandingFor(env, values.client)).name : t(env, 'The admin console');
    const title = t(env, 'Add a second step');
    const carry = hidden('request_id', values.request_id) + hidden('next', values.next) + hidden('csrf', values.csrfToken);
    const method = (description, action) => `<div class="fd-stack" data-gap="2">${action}${cardNote(e(description))}</div>`;
    const authenticator = method(t(env, 'Use a code from an authenticator app.'), `<form method="post" action="/account/mfa">
${carry}${hidden('action', 'start')}${button(t(env, 'Authenticator app'), { variant: 'outline', block: true, size: 'lg' })}</form>`);
    const passkey = method(t(env, 'Use your device’s screen lock.'), button(t(env, 'Passkey'),
        { id: 'passkey-add', variant: 'outline', block: true, size: 'lg', type: 'button' }));
    const codesTitle = t(env, 'Save recovery codes'), nameTitle = t(env, 'Name your passkey');
    const task = `<section class="fd-stack" data-gap="4" id="enrollment-main">
${heading(title, t(env, '{app} asks for one.', { app }))}${messageBox()}
${accountLine(env, session.email, { id: values.request_id, csrf: values.csrfToken })}${authenticator}${passkey}</section>
<section class="fd-stack" data-gap="4" id="passkey-saved" role="region" aria-label="${e(codesTitle)}" tabindex="-1" hidden>
${heading(codesTitle, t(env, 'They are shown once. Each code signs you in one time.'))}
${recoveryCodes(env, [], { id: 'passkey-codes' })}
${button(t(env, 'I’ve saved these'), { id: 'passkey-codes-saved', type: 'button', variant: 'primary', block: true, size: 'lg' })}</section>
<form class="fd-stack" data-gap="4" method="post" action="/account/mfa" id="passkey-rename" hidden>
${heading(nameTitle)}${carry}${hidden('action', 'rename-passkey')}${hidden('id', '')}
${field({ id: 'passkey-name', name: 'name', label: t(env, 'Passkey name'), maxlength: 60, required: true })}
${button(t(env, 'Save name'), { variant: 'primary', block: true, size: 'lg' })}
<a class="fd-link" href="${e(overviewHref)}">${e(t(env, 'Skip'))}</a></form>`;
    const options = { script: hostedScriptPath(env, '/assets/passkey.js'), modules: [FORMS_MODULE], client: values.client, formTargets: values.formTargets };
    return values.toConsole ? consolePage(env, title, task, options) : page(title, task, options);
}
