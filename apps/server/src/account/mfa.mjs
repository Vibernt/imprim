import { hostedScriptPath } from '../pages/browser-feedback.mjs';
// /account/mfa: add an authenticator app, see and regenerate recovery codes, remove a factor.
import { acceptsHtml, readBody, redirect, uniqueParams } from '../lib/http.mjs';
import { invariant } from '../lib/errors.mjs';
import { getSession, requireCsrf, cookies, CSRF_COOKIE, sessionByHash } from '../auth/session.mjs';
import { confirmedFactors } from '../auth/mfa.mjs';
import { changeFactor, readFactors, requireVerifiedFactorEmail } from './factors.mjs';
import { pendingRequest, completeAuthorization, requireAuthorizationSession } from '../oidc/requests.mjs';
import { authorizationFormTargets } from '../oidc/app-start.mjs';
import { safeNext } from '../auth/mfa-challenge.mjs';
import { page, escapeHtml as e } from '../pages/layout.mjs';
import { consoleDestination, consolePage } from '../pages/console-layout.mjs';
import { accountPage } from '../pages/shell.mjs';
import { accountLine, heading, section, button, linkButton, field, otp, hidden, callout, list, setting, badge, messageBox, recoveryCodes } from '../pages/ui.mjs';
import { FORMS_MODULE } from '../pages/forms.mjs';
import { enrollmentPage } from './mfa-enrollment-page.mjs';
import { renamePasskey } from '../webauthn/rename.mjs';
import { t, msg, tPlural, formatDate, useConsoleLocale } from '../i18n/index.mjs';
const codeSaved = msg('I’ve saved these'), continueLabel = msg('Continue');
const csrfOf = request => cookies(request)[CSRF_COOKIE] || '';
const carry = values => hidden('request_id', values.request_id) + hidden('next', values.next);
// A form that posts one action to /account/mfa; `body` and `submit` are already-safe markup.
const post = (request, values, action, body, submit, layout = '') => `<form${layout} method="post" action="/account/mfa">${hidden('csrf', csrfOf(request))}${carry(values)}${hidden('action', action)}${body}${submit}</form>`;
// Short dates in UTC, as WRITING.md asks: "Nov 15, 2026".
const day = (env, time) => formatDate(env, time, { month: 'short', day: 'numeric', year: 'numeric' });
// Where "Cancel" returns to, keeping the app request (or the page to go back to) the person arrived with.
const overviewHref = values => {
    const query = new URLSearchParams(Object.entries({ request_id: values.request_id, next: values.next }).filter(([, v]) => typeof v === 'string' && v));
    return `/account/mfa${query.size ? `?${query}` : ''}`;
};
// Mid sign-in (an app is waiting) each step is a centred screen; otherwise it sits in the account pages, under Security.
const show = (env, session, values, title, description, body, options = {}) => values.toConsole
    ? consolePage(env, title, heading(title, description) + body, { ...options })
    : values.request_id
    ? page(title, heading(title, description) + accountLine(env, values.email, { id: values.request_id, csrf: values.csrfToken }) + body,
        { size: 'md', client: values.client, formTargets: values.formTargets, ...options })
    : accountPage(title, body, { env, session, active: 'security', description, back: [t(env, 'Security'), '/account/security'], ...options });
async function overview(request, env, session, values, message = '') {
    const { factors, passkeys, recovery_count: left } = await readFactors(env, session);
    const hasFactor = factors.length + passkeys.length > 0;
    if (!hasFactor && (values.request_id || values.toConsole)) return enrollmentPage(env, session, values, overviewHref(values));
    const notice = message ? callout(message, '', { tone: 'success', role: 'status' }) : '';
    const add = post(request, values, 'start', '', button(t(env, 'Add authenticator app'), { variant: hasFactor ? 'outline' : 'primary', icon: 'plus' }));
    const apps = factors.length ? list(t(env, 'Authenticator apps'), factors.map(f => ({ title: f.name, desc: e(`${t(env, 'Added {date}', { date: day(env, f.created) })} · ${f.last_used ? t(env, 'last used {date}', { date: day(env, f.last_used) }) : t(env, 'never used')}`),
        trail: post(request, values, 'remove', hidden('factor_id', f.id), button(t(env, 'Remove'), { variant: 'ghost', size: 'lg', 'aria-label': t(env, 'Remove {name}', { name: f.name }) })) })), { divided: Boolean(values.request_id) }) + `<div class="fd-row">${add}</div>`
        : `<p class="fd-body">${e(t(env, 'No authenticator app yet'))}</p><div class="fd-row">${add}</div>`;
    const keys = passkeys.length ? list(t(env, 'Passkeys'), passkeys.map(p => ({ title: p.name, desc: e(t(env, 'Added {date}', { date: day(env, p.created) })), meta: p.backup_eligible ? badge(t(env, 'Synced')) : '',
        trail: `<form method="post" action="/account/passkeys/remove">${hidden('csrf', csrfOf(request))}${hidden('id', p.id)}${button(t(env, 'Remove'), { variant: 'ghost', size: 'lg', 'aria-label': t(env, 'Remove {name}', { name: p.name }) })}</form>` })), { divided: Boolean(values.request_id) })
        : `<p class="fd-body">${e(t(env, 'No passkeys yet'))}</p>`;
    const addKey = button(t(env, 'Add passkey'), { id: 'passkey-add', type: 'button', variant: 'outline', size: 'lg', icon: 'key-round' });
    const nameKey = `<form class="fd-form" method="post" action="/account/mfa" id="passkey-rename" hidden>
${hidden('csrf', csrfOf(request))}${carry(values)}${hidden('action', 'rename-passkey')}${hidden('id', '')}
${field({ id: 'passkey-name', name: 'name', label: t(env, 'Passkey name'), maxlength: 60, required: true })}
<div class="fd-row" data-wrap>${button(t(env, 'Save name'), { variant: 'outline', size: 'lg' })}
<a class="fd-link" href="${e(overviewHref(values))}">${e(t(env, 'Keep the default name'))}</a></div></form>`;
    // A passkey added while no codes are left brings recovery codes (webauthn/ceremonies.mjs), so the list is always
    // here: codes may run out after this page loads. passkey.js fills it and shows it until the person says they saved
    // them, then offers the name. Fire's forms.js gives the list Copy all and Download.
    const savedTitle = t(env, 'Save these recovery codes now');
    const keyCodes = `<div class="fd-stack" data-gap="3" id="passkey-saved" role="region" aria-label="${e(savedTitle)}" tabindex="-1" hidden>
${callout(savedTitle, t(env, 'They are shown once. Each code signs you in one time.'), { tone: 'warning' })}${recoveryCodes(env, [], { id: 'passkey-codes', level: 3 })}
<div class="fd-row">${button(t(env, 'I’ve saved these'), { id: 'passkey-codes-saved', type: 'button', variant: hasFactor ? 'outline' : 'primary' })}</div></div>`;
    const continueSignIn = (values.request_id || values.toConsole) && hasFactor && session.mfa_at
        ? post(request, values, 'continue', '', button(t(env, 'Continue'), { variant: 'primary', size: 'lg', block: true })) : '';
    const codes = hasFactor ? section(t(env, 'Recovery codes'), t(env, 'Each code works once, for when you can’t use your app or passkey.'),
        setting(left ? tPlural(env, left, '{count} unused code', '{count} unused codes') : t(env, 'No unused codes'), t(env, 'New codes replace every old one.'), post(request, values, 'recovery', '', button(t(env, 'Generate new codes'), { variant: 'outline', size: 'sm', icon: 'refresh-cw' })))) : '';
    return show(env, session, values, t(env, 'Second step'), t(env, 'Ask for a code or a passkey each time you sign in.'), notice +
        section(t(env, 'Authenticator apps'), t(env, 'Apps that show a new 6-digit code every 30 seconds.'), apps) +
        section(t(env, 'Passkeys'), t(env, 'Sign in with this device’s screen lock instead of a code.'), keys + `<div class="fd-row">${addKey}</div>${messageBox()}` + keyCodes + nameKey) +
        codes + continueSignIn, { script: hostedScriptPath(env, '/assets/passkey.js'), modules: [FORMS_MODULE] });
}
export async function mfaAccount(request, env, ctx) {
    const session = await getSession(request, env);
    invariant(session, 'login_required', 'Sign in first.', 401);
    requireVerifiedFactorEmail(session);
    const get = request.method === 'GET';
    const values = get ? uniqueParams(new URL(request.url).searchParams) : await readBody(request, 'form');
    values.toConsole = env.CONSOLE_SIGN_IN = consoleDestination(values);
    values.csrfToken = csrfOf(request);
    if (env.CONSOLE_SIGN_IN) useConsoleLocale(env);
    if (!get) await requireCsrf(request, env, session, values.csrf);
    const pending = values.request_id ? await pendingRequest(env, request, values.request_id) : null;
    if (pending) {
        requireAuthorizationSession(pending.row, session);
        Object.assign(values, { client: pending.client, formTargets: authorizationFormTargets(env, pending), email: session.email, csrfToken: csrfOf(request) });
    }
    if (get) {
        if (values.verify === '1' && !values.request_id && (await confirmedFactors(env, session.user_id)).length)
            return redirect(`/mfa?next=${encodeURIComponent(safeNext(values.next))}`);
        return overview(request, env, session, values);
    }
    if (values.action === 'rename-passkey') {
        await renamePasskey(env, session, values);
        return redirect(overviewHref(values));
    }
    if (values.action === 'continue') {
        if (pending) {
            return completeAuthorization(env, request, pending.row.id, await sessionByHash(env, session.hash));
        }
        return redirect(`${env.ISSUER}${values.next ? safeNext(values.next) : '/account/mfa'}`);
    }
    const result = await changeFactor(env, ctx, session, values.action, values, { retrySetup: acceptsHtml(request) });
    if (values.action === 'start' || result.error) {
        const { factor_id: id, secret, qr, name, error } = result;
        const key = `<div class="fd-stack" data-gap="2"><p class="fd-small fd-muted">${e(t(env, 'Can’t scan it? Enter this setup key in the app instead.'))}</p><p><code class="fd-code" id="totp-secret">${e(secret)}</code></p></div>`;
        const confirm = post(request, values, 'confirm', hidden('factor_id', id) +
            field({ id: 'name', label: t(env, 'Name'), name: 'name', value: name, maxlength: 60, required: true, hint: t(env, 'Shown in your list, so you can tell your apps apart.') }) +
            otp({ id: 'code', label: t(env, 'Code'), name: 'code', error, autofocus: Boolean(error) }),
            `${button(t(env, 'Add authenticator app'), { variant: 'primary', block: true })}<a class="fd-link" href="${e(overviewHref(values))}">${e(t(env, 'Cancel'))}</a>`, ' class="fd-form"');
        return show(env, session, values, t(env, 'Add authenticator app'), t(env, 'Scan the code, then enter the 6-digit code your app shows.'),
            `<div class="fd-stack" data-gap="4"><figure class="fd-qr">${qr}</figure>${key}</div>` + confirm, { modules: [FORMS_MODULE], status: error ? 400 : 200 });
    }
    if (values.action === 'confirm') {
        const { recovery_codes: codes } = result;
        const saved = codes.length ? callout(t(env, 'Save these recovery codes now'), t(env, 'They are shown once. Each code signs you in one time if you lose your authenticator app.'), { tone: 'warning' }) +
            recoveryCodes(env, codes) : '';
        const task = codes.length ? t(env, 'Save recovery codes') : t(env, 'Second step is on');
        const description = codes.length ? t(env, 'They are shown once. Each code signs you in one time.') : t(env, 'Sign-ins now ask for a code from this app.');
        const next = post(request, values, 'continue', '', button(t(env, codes.length ? codeSaved : continueLabel), { variant: 'primary', size: 'lg', block: true }));
        if (values.toConsole) return consolePage(env, task, heading(task, description) + (codes.length ? recoveryCodes(env, codes) : '') + next, { modules: [FORMS_MODULE] });
        if (values.request_id) return page(task, heading(task, description) + (codes.length ? recoveryCodes(env, codes) : '') + next,
            { size: 'md', client: values.client, formTargets: values.formTargets, modules: [FORMS_MODULE] });
        return show(env, session, values, task, description, saved + next, { modules: [FORMS_MODULE] });
    }
    if (values.action === 'remove') return overview(request, env, session, values, t(env, 'Authenticator app removed'));
    if (values.action === 'recovery') {
        const { recovery_codes: codes } = result;
        return show(env, session, values, t(env, 'New recovery codes'), t(env, 'Your old codes stopped working. Save these before you leave.'),
            callout(t(env, 'Save these codes now'), t(env, 'They are shown once. Each code signs you in one time.'), { tone: 'warning' }) + recoveryCodes(env, codes) +
            `<div class="fd-row">${linkButton(t(env, 'Done'), overviewHref(values), { variant: 'primary' })}</div>`, { modules: [FORMS_MODULE] });
    }
    invariant(false, 'invalid_request', 'Unknown action.');
}
