// Passkey ceremonies. Challenges are single-use and bound to the browser that asked; credentials are realm-scoped
// (the RP ID is the realm's host) and user verification (PIN or biometric) is always required.
import { t } from '../i18n/index.mjs';
import { readBody, json, tokenShape, redirect } from '../lib/http.mjs';
import { invariant } from '../lib/errors.mjs';
import { randomToken, sha256, b64url, from64 } from '../lib/crypto.mjs';
import { cookies, BROWSER_COOKIE, getSession, requireCsrf, assertOrigin, issueSession, readSessionCookie, sessionByHash } from '../auth/session.mjs';
import { continueSession } from '../auth/session-continuation.mjs';
import { verifyRegistration, verifyAssertion } from './verify.mjs';
import { pendingRequest, requireAuthorizationAccount, completeAuthorization } from '../oidc/requests.mjs';
import { canSignInForWorkspaceJoin } from '../workspaces/join-policy.mjs';
import { requireMethod } from '../oidc/sign-in-methods.mjs';
import { accountUnavailable, admitted, appSignInBarred } from '../services/admission.mjs';
import { reportSignInRefusal, signInRefusal } from '../auth/sign-in-refusals.mjs';
import { platformAddressPage } from '../pages/sign-in-refusal.mjs';
import { confirmedFactors, mfaStatement, forgetDevices, recoveryStatements, FRESH_MFA_MS, hasFactorSql, clearOrphanedRecovery } from '../auth/mfa.mjs';
import { safeNext } from '../auth/mfa-challenge.mjs';
import { attempt, clearFailures, mfaFailureKey } from '../auth/rate-limit.mjs';
import { audit } from '../services/audit.mjs';
import { notify } from '../services/notify.mjs';
import { requireChange, writeGuardFailed } from '../account/write-guard.mjs';
import { realmId } from '../realms/realm.mjs';
const CHALLENGE_MS = 300000, FRESH_AUTH_MS = 600000;
const rp = env => ({ id: new URL(env.ISSUER).hostname, origin: env.ISSUER, name: env.REALM.display_name });
const browserHash = async request => {
    const browser = cookies(request)[BROWSER_COOKIE];
    invariant(tokenShape(browser), 'browser_binding', 'Reload the page and try again.', 403);
    return sha256(browser);
};
async function newChallenge(env, request, purpose, { userId = null, requestId = null } = {}) {
    const challenge = randomToken();
    await env.DB.prepare('INSERT INTO webauthn_challenges(hash,purpose,user_id,request_id,browser_hash,expires_at) VALUES(?,?,?,?,?,?)')
        .bind(await sha256(challenge), purpose, userId, requestId, await browserHash(request), Date.now() + CHALLENGE_MS).run();
    return challenge;
}
// Reads the challenge the authenticator signed and claims it once, for this purpose and browser.
async function claimChallenge(env, request, purpose, clientDataJSON, userId = null) {
    let challenge;
    try { challenge = JSON.parse(new TextDecoder().decode(from64(clientDataJSON))).challenge; } catch { invariant(false, 'invalid_grant', 'Malformed client data.', 400); }
    invariant(tokenShape(challenge), 'invalid_grant', 'Malformed challenge.', 400);
    const binding = [await sha256(challenge), purpose, await browserHash(request), Date.now()];
    const row = await env.DB.prepare(`DELETE FROM webauthn_challenges WHERE hash=? AND purpose=? AND browser_hash=? AND expires_at>?
        AND (? IS NULL OR user_id=?) RETURNING *`).bind(...binding, userId, userId).first();
    if (!row && userId) {
        const other = await env.DB.prepare(`SELECT 1 FROM webauthn_challenges WHERE hash=? AND purpose=? AND browser_hash=? AND expires_at>? AND user_id<>?`)
            .bind(...binding, userId).first();
        invariant(!other, 'access_denied', 'This passkey request belongs to another session.', 403);
    }
    invariant(row, 'invalid_grant', 'This passkey request expired or was already used. Try again.', 400);
    return { challenge, row };
}
const amrFor = backupEligible => [backupEligible ? 'swk' : 'hwk', 'user'];
// WebAuthn caps publicKey.user.id at 64 bytes; imported user IDs longer than 64 UTF-8 bytes use their 32-byte SHA-256 digest.
async function userHandleFor(userId) {
    const bytes = new TextEncoder().encode(userId);
    if (bytes.byteLength <= 64) return b64url(bytes);
    return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
export const credentials = (env, userId) => env.DB.prepare('SELECT id,name,created,last_used,backup_eligible FROM webauthn_credentials WHERE user_id=? AND realm_id=? ORDER BY created').bind(userId, realmId(env)).all().then(r => r.results);
// Registration: from a signed-in session, with the same freshness as adding any second factor.
export async function registrationOptions(request, env) {
    const session = await getSession(request, env);
    invariant(session, 'login_required', 'Sign in first.', 401);
    const body = await readBody(request);
    await requireCsrf(request, env, session, body.csrf);
    return json(await beginPasskey(request, env, session));
}
async function requirePasskeyFreshness(env, session) {
    const now = Date.now(), factors = await confirmedFactors(env, session.user_id);
    if (factors.length) invariant(session.mfa_at && session.mfa_at > now - FRESH_MFA_MS, 'mfa_required', 'Confirm with your current second factor at /mfa?next=/account/mfa first.', 403);
    else invariant(session.auth_time * 1000 > now - FRESH_AUTH_MS, 'reauth_required', 'Sign in again (within ten minutes) first.', 403);
}
export async function beginPasskey(request, env, session) {
    invariant(session.email_verified === 1, 'access_denied', 'Confirm your email with a sign-in link first.', 403);
    await requirePasskeyFreshness(env, session);
    const challenge = await newChallenge(env, request, 'register', { userId: session.user_id }), party = rp(env);
    return { publicKey: { challenge, rp: { id: party.id, name: party.name },
        user: { id: await userHandleFor(session.user_id), name: session.email, displayName: session.display_name || session.email },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' }, attestation: 'none', timeout: CHALLENGE_MS,
        excludeCredentials: (await credentials(env, session.user_id)).map(c => ({ type: 'public-key', id: c.id })) } };
}
export async function register(request, env, ctx) {
    const session = await getSession(request, env);
    invariant(session, 'login_required', 'Sign in first.', 401);
    const body = await readBody(request);
    await requireCsrf(request, env, session, body.csrf);
    return json(await addPasskey(request, env, ctx, session, body));
}
export async function addPasskey(request, env, ctx, session, body) {
    invariant(session.email_verified === 1, 'access_denied', 'Confirm your email with a sign-in link first.', 403);
    await requirePasskeyFreshness(env, session);
    const { challenge } = await claimChallenge(env, request, 'register', body.clientDataJSON, session.user_id);
    const party = rp(env), result = await verifyRegistration(body, { challenge, origin: party.origin, rpId: party.id });
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 60) : t(env, 'Passkey');
    // Whatever the first factor is, the person gets recovery codes with it (shown once).
    const unused = (await env.DB.prepare('SELECT count(*) n FROM recovery_codes WHERE user_id=? AND used_at IS NULL').bind(session.user_id).first()).n;
    const recovery = unused ? { codes: [], statements: [] } : await recoveryStatements(env, session.user_id);
    const now = Date.now();
    try {
        await env.DB.batch([
            env.DB.prepare(`INSERT INTO admin_assertions(ok) VALUES(EXISTS(
                SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
                WHERE s.hash=?2 AND s.user_id=?1 AND s.expires_at>?3
                    AND u.status='active' AND u.merged_into IS NULL AND u.realm_id=?4
                    AND ((s.mfa_at IS NOT NULL AND s.mfa_at>?5)
                        OR (NOT (${hasFactorSql}) AND s.auth_time * 1000 > ?6))))`)
                .bind(session.user_id, session.hash, now, realmId(env), now - FRESH_MFA_MS, now - FRESH_AUTH_MS),
            ...(unused ? [] : [env.DB.prepare(`INSERT INTO admin_assertions(ok) VALUES(NOT EXISTS (
                SELECT 1 FROM recovery_codes WHERE user_id=? AND used_at IS NULL))`).bind(session.user_id)]),
            ...recovery.statements,
            env.DB.prepare('INSERT INTO webauthn_credentials(id,realm_id,user_id,public_key,alg,sign_count,backup_eligible,name,created) VALUES(?,?,?,?,?,?,?,?,?)')
                .bind(result.credentialId, realmId(env), session.user_id, JSON.stringify(result.publicKey.jwk), result.publicKey.alg, result.counter, result.backupEligible ? 1 : 0, name, now),
            mfaStatement(env, session, amrFor(result.backupEligible)), forgetDevices(env, session.user_id),
            env.DB.prepare("INSERT INTO audit(event,actor,detail,created,realm_id) VALUES('passkey_added',?,'{}',?,?)").bind(session.user_id, now, env.REALM.id)]);
    } catch (error) {
        if (writeGuardFailed(error)) invariant(false, 'conflict', 'The second-factor setup changed. Reload the page and try again.', 409);
        invariant(!String(error.message).includes('UNIQUE'), 'conflict', 'This passkey is already registered.', 409);
        throw error;
    }
    notify(env, ctx, session.email, 'passkey_added', { name });
    return { added: true, id: result.credentialId, name, recovery_codes: recovery.codes };
}
// Sign-in (purpose 'login', discoverable credentials, from an app that offers passkeys) or second factor ('mfa').
export async function assertionOptions(request, env) {
    assertOrigin(request, env);
    const body = await readBody(request), party = rp(env);
    if (body.purpose === 'mfa') {
        env.SIGN_IN_ATTEMPT = null;
        const session = await getSession(request, env);
        invariant(session, 'login_required', 'Sign in first.', 401);
        await requireCsrf(request, env, session, body.csrf);
        const allow = (await credentials(env, session.user_id)).map(c => ({ type: 'public-key', id: c.id }));
        invariant(allow.length, 'invalid_request', 'You have no passkeys.');
        invariant(body.request_id === undefined || (typeof body.request_id === 'string' && body.request_id.length <= 100), 'invalid_request', 'Invalid request id.');
        const challenge = await newChallenge(env, request, 'mfa', { userId: session.user_id, requestId: body.request_id || null });
        return json({ publicKey: { challenge, rpId: party.id, userVerification: 'required', timeout: CHALLENGE_MS, allowCredentials: allow } });
    }
    invariant(typeof body.request_id === 'string' && body.request_id.length <= 100, 'invalid_request', 'Passkey sign-in starts from an app.');
    const pending = await pendingRequest(env, request, body.request_id);
    requireMethod(pending.client, 'passkey');
    const challenge = await newChallenge(env, request, 'login', { requestId: pending.row.id });
    return json({ publicKey: { challenge, rpId: party.id, userVerification: 'required', timeout: CHALLENGE_MS, allowCredentials: [] } });
}
async function useCredential(env, body, userId = null) {
    invariant(typeof body.id === 'string' && /^[A-Za-z0-9_-]{16,1400}$/.test(body.id), 'invalid_grant', 'Unknown passkey.', 400);
    const credential = await env.DB.prepare('SELECT * FROM webauthn_credentials WHERE id=? AND realm_id=?').bind(body.id, realmId(env)).first();
    invariant(credential && (!userId || credential.user_id === userId), 'invalid_grant', 'This passkey is not registered for this account.', 400);
    if (body.userHandle) invariant(body.userHandle === await userHandleFor(credential.user_id), 'invalid_grant', 'Passkey user mismatch.', 400);
    return credential;
}
async function updateCredentialUse(env, credential, counter) {
    // The counter moves forward atomically: a concurrent replay of the same assertion loses.
    const moved = await env.DB.prepare('UPDATE webauthn_credentials SET sign_count=?,last_used=? WHERE id=? AND sign_count=?')
        .bind(counter, Date.now(), credential.id, credential.sign_count).run();
    invariant(moved.meta.changes === 1, 'invalid_grant', 'This passkey was just used. Try again.', 400);
}
export async function assertionVerify(request, env, ctx) {
    assertOrigin(request, env);
    const body = await readBody(request), party = rp(env);
    const purpose = body.purpose === 'mfa' ? 'mfa' : 'login';
    let session = null;
    if (purpose === 'mfa') {
        env.SIGN_IN_ATTEMPT = null;
        session = await getSession(request, env);
        invariant(session, 'login_required', 'Sign in first.', 401);
        await requireCsrf(request, env, session, body.csrf);
        invariant(await attempt(env, mfaFailureKey(session.user_id)), 'rate_limit', 'Too many attempts. Wait fifteen minutes.', 429, undefined, 'limited_15');
    }
    const { challenge, row } = await claimChallenge(env, request, purpose, body.clientDataJSON, session?.user_id ?? null);
    const pending = purpose === 'login' ? await pendingRequest(env, request, row.request_id) : null;
    if (pending) requireMethod(pending.client, 'passkey');
    if (purpose === 'mfa') invariant(row.user_id === session.user_id, 'invalid_grant', 'This passkey request belongs to another session.', 400);
    // Discoverable sign-in identifies the account by the authenticator's userHandle, which must be present (§7.2 step 6).
    if (purpose === 'login') invariant(typeof body.userHandle === 'string' && body.userHandle, 'invalid_grant', 'This passkey did not identify an account.', 400);
    const credential = await useCredential(env, body, session?.user_id);
    const result = await verifyAssertion(body, credential, { challenge, origin: party.origin, rpId: party.id });
    const amr = amrFor(result.backupEligible);
    if (purpose === 'mfa') {
        await updateCredentialUse(env, credential, result.counter);
        await clearFailures(env, mfaFailureKey(session.user_id));
        await env.DB.batch([mfaStatement(env, session, amr), env.DB.prepare("INSERT INTO audit(event,actor,detail,created,realm_id) VALUES('mfa_verified',?,'{\"type\":\"passkey\"}',?,?)").bind(session.user_id, Date.now(), env.REALM.id)]);
        const current = await sessionByHash(env, session.hash);
        if (row.request_id) {
            const pending = await pendingRequest(env, request, row.request_id);
            const response = await completeAuthorization(env, request, pending.row.id, current);
            return json({ redirect: response.headers.get('location') });
        }
        return json({ redirect: `${env.ISSUER}${safeNext(body.next)}` });
    }
    // Passwordless sign-in: the passkey with user verification is possession plus PIN or biometric, so it also
    // satisfies a second-factor policy.
    const user = await env.DB.prepare('SELECT * FROM users WHERE id=? AND realm_id=?').bind(credential.user_id, realmId(env)).first();
    env.SIGN_IN_ATTEMPT.email = user?.email;
    env.SIGN_IN_ATTEMPT.audit = true;
    if (user && await appSignInBarred(env, user.email)) {
        await reportSignInRefusal(env, 'admin_address');
        return platformAddressPage(env, pending, user.email);
    }
    if (!user || accountUnavailable(user)) throw signInRefusal('account_unavailable', user?.email);
    if (!await admitted(env, pending.client, user.email, 'provider') &&
        !await canSignInForWorkspaceJoin(env, pending, { userId: user.id }))
        throw signInRefusal('not_invited', user.email);
    requireAuthorizationAccount(pending.row, user.id);
    await updateCredentialUse(env, credential, result.counter);
    const previous = await readSessionCookie(request, env);
    const signed = await issueSession(env, user, 'passkey');
    await env.DB.prepare('UPDATE sessions SET mfa_at=?,amr=? WHERE hash=?').bind(Date.now(), JSON.stringify([...amr, 'mfa']), signed.session.hash).run();
    await audit(env, 'sign_in', user.id, { method: 'passkey' });
    const response = await completeAuthorization(env, request, pending.row.id, await sessionByHash(env, signed.session.hash), signed.cookies);
    const result2 = json({ redirect: response.headers.get('location') });
    for (const value of response.headers.getSetCookie()) result2.headers.append('set-cookie', value);
    await continueSession(env, previous, signed.session);
    return result2;
}
export async function removePasskey(request, env, ctx) {
    const session = await getSession(request, env);
    invariant(session, 'login_required', 'Sign in first.', 401);
    const body = await readBody(request, 'form');
    await requireCsrf(request, env, session, body.csrf);
    await deletePasskey(env, ctx, session, body);
    return redirect(`${env.ISSUER}/account/mfa`);
}

export async function deletePasskey(env, ctx, session, { id }) {
    invariant(session.mfa_at && session.mfa_at > Date.now() - FRESH_MFA_MS, 'mfa_required', 'Enter a second factor at /mfa?next=/account/mfa first (within ten minutes).', 403);
    invariant(typeof id === 'string' && /^[A-Za-z0-9_-]{16,1400}$/.test(id), 'invalid_request', 'Choose a passkey to remove.');
    let gone;
    try {
        [gone] = await env.DB.batch([
            env.DB.prepare('DELETE FROM webauthn_credentials WHERE id=? AND user_id=? AND realm_id=? RETURNING name').bind(id, session.user_id, realmId(env)),
            requireChange(env), clearOrphanedRecovery(env, session.user_id), forgetDevices(env, session.user_id),
            env.DB.prepare("INSERT INTO audit(event,actor,detail,created,realm_id) VALUES('passkey_removed',?,'{}',?,?)").bind(session.user_id, Date.now(), env.REALM.id)
        ]);
    } catch (error) {
        if (!writeGuardFailed(error)) throw error;
        invariant(false, 'not_found', 'Passkey not found.', 404);
    }
    notify(env, ctx, session.email, 'passkey_removed', { name: gone.results[0].name });
}
