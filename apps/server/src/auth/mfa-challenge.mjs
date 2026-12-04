import { hostedScriptPath } from '../pages/browser-feedback.mjs';
// /mfa: the second-factor step between primary sign-in and the app (or the admin console).
import { acceptsHtml, readBody, redirect, uniqueParams } from '../lib/http.mjs';
import { invariant } from '../lib/errors.mjs';
import { getSession, requireCsrf, cookies, CSRF_COOKIE, sessionByHash } from './session.mjs';
import { attempt, clearFailures, mfaFailureKey } from './rate-limit.mjs';
import { verifySecondFactor, mfaStatement, trustBrowser, confirmedFactors, acrRequested } from './mfa.mjs';
import { pendingRequest, completeAuthorization } from '../oidc/requests.mjs';
import { authorizationFormTargets } from '../oidc/app-start.mjs';
import { consoleDestination, consolePage } from '../pages/console-layout.mjs';
import { page, escapeHtml } from '../pages/layout.mjs';
import { accountLine, callout, cardNote, result, field, otp, checkbox, hidden, button, orDivider as or, messageBox } from '../pages/ui.mjs';
import { FORMS_MODULE } from '../pages/forms.mjs';
import { personMessage } from '../pages/person-messages.mjs';
import { notify } from '../services/notify.mjs';
import { t, useConsoleLocale } from '../i18n/index.mjs';
// Where a finished second factor may send the person when there is no authorization request.
export const safeNext = value => typeof value === 'string' && !value.includes('//') && !/(?:^|\/)\.\.(?:\/|$|\?)/.test(value) && (
    /^\/(admin|account)(\/[A-Za-z0-9/_.-]*)?(\?[A-Za-z0-9=&%_.-]*)?$/.test(value) ||
    /^\/machine-client\?request_id=[0-9a-f]{32}$/.test(value)) ? value : '/account';
// The page wears the app's brand (client) when the step is part of an app's sign-in.
// The authenticator code goes in one-time-code boxes; a recovery code (longer, with letters) has its own field, reached
// by a link, so each field takes exactly one kind of code. The POST accepts either.
function challenge(env, request, values, { trust, message = '', limited = false, passkey = false, totp = true, pending, session }) {
    const recovery = values.recovery === '1';
    const passkeyOnly = passkey && !totp;
    const other = new URLSearchParams(Object.entries({ recovery: recovery ? '' : '1', request_id: values.request_id, next: values.next }).filter(([, v]) => typeof v === 'string' && v));
    const code = limited ? field({ id: 'code', label: recovery ? t(env, 'Recovery code') : t(env, 'Code'), type: 'text', size: 'lg', disabled: true })
        : recovery
        ? field({ id: 'code', label: t(env, 'Recovery code'), name: 'code', size: 'lg', inputmode: 'text', autocapitalize: 'characters', spellcheck: 'false', autocomplete: 'off', maxlength: 11, required: true, autofocus: true,
            error: message || undefined, hint: message ? undefined : t(env, 'One of the codes you saved when you added your second step. Each works once.') })
        : otp({ id: 'code', label: t(env, 'Code'), name: 'code', autofocus: true, error: message || undefined });
    const form = passkeyOnly && !recovery && !limited ? '' : `<form class="fd-stack" data-gap="4" method="post" action="/mfa">${hidden('csrf', cookies(request)[CSRF_COOKIE] || '')}${hidden('request_id', values.request_id)}${hidden('next', values.next)}${recovery ? hidden('recovery', '1') : ''}
${code}
${trust ? checkbox('trust', t(env, 'Trust this browser for {days} days', { days: trust })) : ''}${button(t(env, 'Continue'), { variant: 'primary', size: 'lg', block: true, disabled: limited })}</form>`;
    const alternative = !limited && passkey
        ? (passkeyOnly && !recovery
            ? button(t(env, 'Use a passkey'), { id: 'passkey-mfa', type: 'button', 'data-request-id': values.request_id || '', 'data-next': values.next || '', variant: 'primary', size: 'lg', block: true, icon: 'key-round' })
            : or(env) + button(t(env, 'Use a passkey instead'), { id: 'passkey-mfa', type: 'button', 'data-request-id': values.request_id || '', 'data-next': values.next || '', variant: 'outline', size: 'lg', block: true, icon: 'key-round' }))
        : '';
    const swap = cardNote(`${escapeHtml(recovery
        ? (passkeyOnly ? t(env, 'Have your passkey?') : t(env, 'Have your authenticator app?'))
        : (passkeyOnly ? t(env, 'Can’t use your passkey?') : t(env, 'Lost your authenticator?')))} <a class="fd-link" href="/mfa${other.size ? `?${escapeHtml(String(other))}` : ''}">${escapeHtml(recovery
        ? (passkeyOnly ? t(env, 'Use a passkey') : t(env, 'Enter a code from your app'))
        : t(env, 'Use a recovery code'))}</a>`);
    const head = recovery
        ? result('shield-check', 'accent', t(env, 'Enter a recovery code'), passkeyOnly ? t(env, 'Use it in place of your passkey.') : t(env, 'Use it in place of your authenticator app.'))
        : passkeyOnly
            ? result('key-round', 'accent', t(env, 'Confirm with a passkey'), t(env, 'Use your passkey to finish signing in.'))
            : result('shield-check', 'accent', t(env, 'Enter your code'), t(env, 'Open your authenticator app and enter the six-digit code.'));
    const toConsole = consoleDestination(values);
    const render = toConsole ? consolePage.bind(null, env) : page;
    return render(t(env, 'Second step'), head + (limited ? callout(personMessage(env, 'limited_15').title, personMessage(env, 'limited_15').text, { tone: 'danger' }) : messageBox()) + accountLine(env, session.email, { id: values.request_id, csrf: cookies(request)[CSRF_COOKIE] }) + `<section class="fd-stack" data-gap="3">${form}${alternative}</section>${limited ? '' : swap}`,
        { status: limited ? 429 : message ? 401 : 200, script: passkey ? hostedScriptPath(env, '/assets/passkey.js') : '', modules: recovery || limited || passkeyOnly ? [] : [FORMS_MODULE], client: pending?.client, formTargets: pending ? authorizationFormTargets(env, pending) : [] });
}
async function context(env, request, values) {
    if (!values.request_id) return { pending: null, trust: 0 };
    const pending = await pendingRequest(env, request, values.request_id);
    const demanded = acrRequested(pending.row) || pending.row.max_age != null
        || Boolean(pending.row.agent_client_id && pending.client.agent_consent_mfa === 'required');
    return { pending, trust: demanded ? 0 : pending.client.mfa_trusted_device_days };
}
export async function mfaChallenge(request, env, ctx) {
    const session = await getSession(request, env);
    invariant(session, 'login_required', 'Sign in first.', 401);
    const factors = await confirmedFactors(env, session.user_id);
    invariant(factors.length, 'mfa_enrolment_required', 'Add a second factor at /account/mfa first.', 403);
    const values = request.method === 'POST' ? await readBody(request, 'form') : uniqueParams(new URL(request.url).searchParams);
    env.CONSOLE_SIGN_IN = consoleDestination(values);
    if (env.CONSOLE_SIGN_IN) useConsoleLocale(env);
    const { pending, trust } = await context(env, request, values);
    const passkey = factors.some(f => f.type === 'passkey');
    const totp = factors.some(f => f.type === 'totp');
    if (request.method === 'GET') return challenge(env, request, values, { trust, passkey, totp, pending, session });
    await requireCsrf(request, env, session, values.csrf);
    const key = mfaFailureKey(session.user_id);
    const allowed = await attempt(env, key);
    if (!allowed && acceptsHtml(request)) return challenge(env, request, values, { trust: 0, limited: true, passkey, totp, pending, session });
    invariant(allowed, 'rate_limit', 'Too many attempts. Wait fifteen minutes and try again.', 429, undefined, 'limited_15');
    const result = await verifySecondFactor(env, session.user_id, values.code);
    if (!result) return challenge(env, request, values, { trust, passkey, totp, pending, session, message: personMessage(env, values.recovery === '1' ? 'recovery_wrong' : 'code_wrong').text });
    await clearFailures(env, key);
    await env.DB.batch([mfaStatement(env, session, result.amr),
        env.DB.prepare("INSERT INTO audit(event,actor,detail,created,realm_id) VALUES(?,?,'{}',?,?)").bind(result.kind === 'recovery' ? 'recovery_code_used' : 'mfa_verified', session.user_id, Date.now(), env.REALM.id)]);
    if (result.kind === 'recovery') notify(env, ctx, session.email, 'recovery_code_used');
    const responseCookies = values.trust === '1' && trust ? [await trustBrowser(env, session.user_id, pending.client.id, trust, request)] : [];
    const current = await sessionByHash(env, session.hash);
    if (pending) return completeAuthorization(env, request, pending.row.id, current, responseCookies);
    return redirect(`${env.ISSUER}${safeNext(values.next)}`, responseCookies);
}
