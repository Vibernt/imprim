// Email links: neutral async delivery, hash-only tokens, explicit verification and shared session issuance.
import { readBody, json, tokenShape, redirect } from '../lib/http.mjs';
import { sha256 } from '../lib/crypto.mjs';
import { invariant } from '../lib/errors.mjs';
import { cookies, BROWSER_COOKIE, assertOrigin, issueSession, readSessionCookie } from './session.mjs';
import { continueSession } from './session-continuation.mjs';
import { requireTurnstile } from './turnstile.mjs';
import { limitEmail, limitDegradedAddress } from './rate-limit.mjs';
import { accountUnavailable, admitted, appSignInBarred, ensureUser, normalizeEmail, isAdmin, admitSession, userByEmail } from '../services/admission.mjs';
import { pendingRequest, requireAuthorizationAccount, completeAuthorization } from '../oidc/requests.mjs';
import { requireMethod } from '../oidc/sign-in-methods.mjs';
import { audit } from '../services/audit.mjs';
import { claimMailbox } from '../services/access.mjs';
import { deliverMagicLink } from './magic-delivery.mjs';
import { claimMagicLink } from './magic-link.mjs';
import { requireLiveSignup, signupWorkspaceName } from './signup-policy.mjs';
import { completeOpenSignup } from '../workspaces/signup.mjs';
import { completeAdmittedProviderSignup } from '../workspaces/signup-account.mjs';
import { submitSignupApproval } from '../workspaces/signup-requests.mjs';
import { checkEmailCookie } from './check-email-state.mjs';
import { canSignInForWorkspaceJoin } from '../workspaces/join-policy.mjs';
import { reportSignInRefusal, signInRefusal } from './sign-in-refusals.mjs';
import { platformAddressPage } from '../pages/sign-in-refusal.mjs';
import { safeAdminNext } from '../pages/console-layout.mjs';

export async function requestMagic(request, env, ctx, { consoleForm = false, loginForm = false, input: preRead = null } = {}) {
    assertOrigin(request, env);
    const input = preRead ?? await readBody(request, consoleForm || loginForm ? 'form' : 'json');
    const body = consoleForm
        ? { email: input.email, turnstile: input['cf-turnstile-response'], next: input.next }
        : loginForm
        ? { email: input.email, request_id: input.request_id, purpose: input.purpose, workspace_name: input.workspace_name, turnstile: input['cf-turnstile-response'], browser_page: true }
        : input;
    if (consoleForm && typeof body.next === 'string' && body.next) env.CONSOLE_NEXT = safeAdminNext(body.next);
    const email = normalizeEmail(body.email);
    env.SIGN_IN_ATTEMPT.email = email;
    const browser = cookies(request)[BROWSER_COOKIE];
    invariant(tokenShape(browser), 'browser_binding', 'Open the sign-in page first.', 403, undefined, 'cookies');
    if (loginForm) invariant(typeof body.request_id === 'string' && body.request_id, 'invalid_request', 'Authorization request required.', 400, undefined, 'expired');
    const pending = body.request_id ? await pendingRequest(env, request, body.request_id) : null;
    // 'password' links prove the mailbox before setting or resetting a password, for apps that offer passwords.
    const purpose = body.purpose === 'signup' || body.purpose === 'password' ? body.purpose : 'sign_in';
    if (purpose === 'signup') await requireLiveSignup(env, pending);
    if (purpose === 'password') invariant(pending, 'invalid_request', 'Password setup starts from an app.');
    if (pending) requireMethod(pending.client, purpose === 'password' ? 'password' : 'email');
    const name = purpose === 'signup' ? signupWorkspaceName(body.workspace_name) : null;
    invariant(env.EMAIL?.send && env.EMAIL_FROM, 'email_config', 'Transactional email is not configured.', 503);
    const challenge = await requireTurnstile(env, body.turnstile, request);
    if (challenge.mode === 'degraded') {
        await audit(env, 'turnstile_degraded', null, { action: purpose === 'signup' ? 'signup' : 'sign_in' });
        invariant(await limitDegradedAddress(env, request), 'rate_limit', 'Too many requests.', 429);
    }
    const adminNext = !pending ? safeAdminNext(body.next) : null;
    // Return before admission and delivery so eligible/ineligible addresses have the same public response path.
    ctx.waitUntil(deliverMagic(env, request, email, browser, pending, challenge.mode, purpose, name, adminNext).catch(async () => {
        console.error(JSON.stringify({ type: 'magic_delivery_failed', code: 'delivery_failed' }));
        await reportSignInRefusal(env, 'link_skipped');
        await audit(env, 'magic_delivery_failed', null, { code: 'delivery_failed' });
    }));
    if (consoleForm) {
        const dest = adminNext !== '/admin' ? `/admin/check-email?next=${encodeURIComponent(adminNext)}` : '/admin/check-email';
        return redirect(dest, [checkEmailCookie('', body.email)]);
    }
    if (loginForm) return redirect(`/check-email?request_id=${encodeURIComponent(pending.row.id)}`, [checkEmailCookie(pending.row.id, body.email, purpose)]);
    return json({ accepted: true }, purpose === 'signup' ? 202 : 200, body.browser_page === true
        ? { 'set-cookie': checkEmailCookie(pending?.row.id || '', body.email, purpose) } : {});
}
async function deliverMagic(env, request, email, browser, pending, challengeMode, purpose, name, next = null) {
    if (!await limitEmail(env, email, request, challengeMode === 'degraded')) return reportSignInRefusal(env, 'rate_limited');
    env.SIGN_IN_ATTEMPT.audit = challengeMode !== 'degraded';
    if (!pending && !await isAdmin(env, email)) return reportSignInRefusal(env, 'link_skipped');
    if (pending && await appSignInBarred(env, email)) return reportSignInRefusal(env, 'admin_address');
    const existing = await userByEmail(env, email);
    if (accountUnavailable(existing)) return reportSignInRefusal(env, 'account_unavailable');
    if (challengeMode === 'degraded') {
        if (!existing) return reportSignInRefusal(env, 'turnstile_failed');
    }
    const allowed = await admitted(env, pending?.client, email);
    if (purpose === 'signup' && allowed) purpose = 'sign_in';
    if (!allowed && !(purpose === 'sign_in' && await canSignInForWorkspaceJoin(env, pending, { email }))) {
        if (purpose !== 'signup' || challengeMode === 'degraded') return reportSignInRefusal(env, 'not_invited');
    }
    await deliverMagicLink(env, pending, await sha256(browser), {
        email, purpose, workspace_name: purpose === 'signup' ? name : null, next
    });
}
export async function verifyMagic(request, env, ctx) {
    const { row, browserResponse, moved, next } = await claimMagicLink(request, env);
    const pending = row.request_id ? await pendingRequest(env, request, row.request_id) : null;
    if (pending) requireMethod(pending.client, row.purpose === 'password' ? 'password' : 'email');
    env.SIGN_IN_ATTEMPT.email = row.email;
    env.SIGN_IN_ATTEMPT.audit = Boolean(pending);
    if (pending && await appSignInBarred(env, row.email)) {
        await reportSignInRefusal(env, 'admin_address');
        return platformAddressPage(env, pending, row.email);
    }
    const existing = await userByEmail(env, row.email);
    if (accountUnavailable(existing)) throw signInRefusal('account_unavailable', row.email);
    if (pending) requireAuthorizationAccount(pending.row, existing?.id);
    let user;
    if (row.purpose === 'signup') {
        const mode = await requireLiveSignup(env, pending);
        if (row.provider) requireMethod(pending.client, row.provider);
        if (row.provider && await admitted(env, pending.client, row.email)) {
            user = await completeAdmittedProviderSignup(env, pending, row, mode);
        } else if (mode === 'approval') {
            const location = await submitSignupApproval(env, ctx, pending, row);
            return browserResponse ? json({ redirect: location }) : redirect(location);
        } else {
            user = await completeOpenSignup(env, pending, row);
        }
    } else {
        user = await verifiedUser(env, ctx, pending, row, existing);
    }
    const previous = await readSessionCookie(request, env);
    const signed = await issueSession(env, user, 'email', null, !pending);
    await audit(env, 'sign_in', user.id, { method: 'email', ...(moved ? { email_link_other_browser: true } : {}) });
    // A 'password' link is mailbox proof: record the admission now, so a domain-admitted newcomer stays admitted when
    // the sign-in continues as a password session (which is not mailbox proof).
    if (row.purpose === 'password' && pending) await admitSession(env, pending.client, signed.session);
    const response = row.purpose === 'password'
        ? redirect(`${env.ISSUER}/account/password?request_id=${encodeURIComponent(row.request_id)}`, signed.cookies)
        : pending ? await completeAuthorization(env, request, row.request_id, signed.session, signed.cookies)
        : redirect(`${env.ISSUER}${safeAdminNext(next)}`, signed.cookies);
    const result = browserResponse ? json({ redirect: response.headers.get('location') }) : response;
    if (browserResponse) for (const value of signed.cookies) result.headers.append('set-cookie', value);
    await continueSession(env, previous, signed.session);
    return result;
}

async function verifiedUser(env, ctx, pending, row, existing) {
    if (!await admitted(env, pending?.client, row.email) &&
        !(row.purpose === 'sign_in' && await canSignInForWorkspaceJoin(env, pending, { email: row.email })))
        throw signInRefusal('not_invited', row.email);
    if (existing?.status === 'active' && !existing.merged_into) await claimMailbox(env, existing, ctx);
    return ensureUser(env, row.email);
}
