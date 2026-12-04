// Email-and-password sign-in. The same generic error covers an unknown email, a missing password and a wrong one,
// and the same key derivation runs in every case.
import { readBody, json, tokenShape } from '../lib/http.mjs';
import { invariant } from '../lib/errors.mjs';
import { cookies, BROWSER_COOKIE, assertOrigin, issueSession, readSessionCookie } from './session.mjs';
import { continueSession } from './session-continuation.mjs';
import { requireTurnstile } from './turnstile.mjs';
import { limitDegradedAddress, attempt, clearFailures, passwordKey } from './rate-limit.mjs';
import { verifyPassword, needsRehash, hashPassword } from './password-hash.mjs';
import { admitted, appSignInBarred, normalizeEmail } from '../services/admission.mjs';
import { pendingRequest, requireAuthorizationAccount, completeAuthorization } from '../oidc/requests.mjs';
import { requireMethod } from '../oidc/sign-in-methods.mjs';
import { audit } from '../services/audit.mjs';
import { realmId } from '../realms/realm.mjs';
import { canSignInForWorkspaceJoin } from '../workspaces/join-policy.mjs';
import { reportSignInRefusal, signInRefusal } from './sign-in-refusals.mjs';
import { platformAddressPage } from '../pages/sign-in-refusal.mjs';
const WRONG = 'Email or password is incorrect.';
export async function passwordSignIn(request, env, { loginForm = false, input: preRead = null } = {}) {
    assertOrigin(request, env);
    const raw = preRead ?? await readBody(request);
    const body = loginForm
        ? { email: raw.email, password: raw.password, request_id: raw.request_id, turnstile: raw['cf-turnstile-response'] }
        : raw;
    const email = normalizeEmail(body.email);
    env.SIGN_IN_ATTEMPT.email = email;
    invariant(typeof body.password === 'string' && body.password.length > 0 && body.password.length <= 1024, 'invalid_request', 'Enter your password.', 400, undefined, 'password_missing');
    invariant(tokenShape(cookies(request)[BROWSER_COOKIE]), 'browser_binding', 'Open the sign-in page first.', 403, undefined, 'cookies');
    // Administrators sign in with email links only; password sign-in always starts from an app.
    invariant(typeof body.request_id === 'string', 'invalid_request', 'Password sign-in starts from an app.');
    const pending = await pendingRequest(env, request, body.request_id);
    requireMethod(pending.client, 'password');
    const challenge = await requireTurnstile(env, body.turnstile, request);
    if (challenge.mode === 'degraded') {
        await audit(env, 'turnstile_degraded', null, { action: 'password' });
        invariant(await limitDegradedAddress(env, request), 'rate_limit', 'Too many requests.', 429);
    }
    const key = await passwordKey(env, email);
    invariant(await attempt(env, key), 'rate_limit', 'Too many attempts for this account. Wait fifteen minutes, or sign in with an email link.', 429, undefined, 'limited_15');
    env.SIGN_IN_ATTEMPT.audit = challenge.mode !== 'degraded';
    // One query whether or not the account or its password exists, so timing reveals neither.
    const found = await env.DB.prepare(`SELECT u.*,p.algorithm,p.iterations,p.salt,p.hash AS password_hash FROM users u
        LEFT JOIN user_passwords p ON p.user_id=u.id WHERE u.realm_id=? AND u.email=? AND u.status='active' AND u.merged_into IS NULL`).bind(realmId(env), email).first();
    const stored = found?.password_hash ? { algorithm: found.algorithm, iterations: found.iterations, salt: found.salt, hash: found.password_hash } : null;
    const user = found;
    if (!await verifyPassword(body.password, stored)) {
        await reportSignInRefusal(env, 'invalid_credentials');
        await audit(env, 'password_failed', user?.id ?? null, {});
        invariant(false, 'invalid_grant', WRONG, 401, undefined, 'password_wrong');
    }
    if (await appSignInBarred(env, email)) {
        await reportSignInRefusal(env, 'admin_address');
        return platformAddressPage(env, pending, email);
    }
    await clearFailures(env, key);
    // A password proves knowledge, not current control of the mailbox, so domain rules do not admit by it.
    if (!await admitted(env, pending.client, email, 'provider') &&
        !await canSignInForWorkspaceJoin(env, pending, { userId: user.id }))
        throw signInRefusal('not_invited', email);
    requireAuthorizationAccount(pending.row, user.id);
    if (needsRehash(stored)) {
        const next = await hashPassword(body.password);
        await env.DB.prepare('UPDATE user_passwords SET algorithm=?,iterations=?,salt=?,hash=?,updated=? WHERE user_id=? AND hash=?')
            .bind(next.algorithm, next.iterations, next.salt, next.hash, Date.now(), user.id, stored.hash).run();
    }
    const previous = await readSessionCookie(request, env);
    const signed = await issueSession(env, user, 'password');
    await audit(env, 'sign_in', user.id, { method: 'password' });
    const response = await completeAuthorization(env, request, pending.row.id, signed.session, signed.cookies);
    if (loginForm) {
        await continueSession(env, previous, signed.session);
        return response;
    }
    const result = json({ redirect: response.headers.get('location') });
    for (const value of response.headers.getSetCookie()) result.headers.append('set-cookie', value);
    await continueSession(env, previous, signed.session);
    return result;
}
