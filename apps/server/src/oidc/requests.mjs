import { validateAgentRequest } from '../agents/authorize.mjs';
import { cookies, BROWSER_COOKIE } from '../auth/session.mjs';
import { sha256, safeEqual, randomToken } from '../lib/crypto.mjs';
import { AppError, invariant } from '../lib/errors.mjs';
import { redirect } from '../lib/http.mjs';
import { getClient, registeredUri } from './clients.mjs';
import { appStartUrl } from './app-start.mjs';
import { requireMethod } from './sign-in-methods.mjs';
import { sessionByHash } from '../auth/session.mjs';
import { admitSession, admissionGuard, appSignInBarred } from '../services/admission.mjs';
import { recordSignInRefusal, signInRefusal } from '../auth/sign-in-refusals.mjs';
import { mfaGate } from '../auth/mfa.mjs';
import { useLocale } from '../i18n/index.mjs';
import { offerWorkspaceAccess } from '../workspaces/access-offer.mjs';
import { offerWorkspaceJoin } from '../workspaces/join-policy.mjs';
// max_age is whole seconds since auth_time, which is itself whole seconds (OIDC Core 3.1.2.1). Comparing the rounded
// auth_time with the clock in milliseconds would refuse a sign-in made late in a second, one second too soon.
export const withinMaxAge = (authTime, maxAge, now = Date.now()) => Math.floor(now / 1000) - authTime <= maxAge;
export async function pendingRequest(env, request, id) {
    const shaped = typeof id === 'string' && id.length <= 100 && id;
    if (!shaped) env.SIGN_IN_EXPIRED = true;
    invariant(shaped, 'invalid_request', 'Authorization request required.', 400, undefined, 'expired');
    const row = await env.DB.prepare(`SELECT r.* FROM auth_requests r JOIN clients c ON c.id=r.client_id
        WHERE r.id=? AND c.realm_id=?`).bind(id, env.REALM.id).first();
    const browser = cookies(request)[BROWSER_COOKIE];
    const bound = row && browser && await safeEqual(await sha256(browser), row.browser_hash);
    // An expired request identifies the app only in its original browser.
    if (row && (bound || row.expires_at > Date.now())) env.SIGN_IN = { app: row.client_id };
    if (!row || row.expires_at <= Date.now()) {
        env.SIGN_IN_EXPIRED = true;
        if (bound) {
            const client = await getClient(env, row.client_id);
            env.SIGN_IN.client = client;
            useLocale(env, { client, uiLocales: row.ui_locales });
        }
    }
    invariant(bound && row.expires_at > Date.now(), 'browser_binding', 'Sign-in must finish in the browser that started it.', 403, undefined, env.SIGN_IN_EXPIRED ? 'expired' : !browser ? 'cookies' : 'other_browser');
    const client = await getClient(env, row.client_id);
    env.SIGN_IN = { app: client.id, id: row.id, client, agent: Boolean(row.agent_client_id) };
    useLocale(env, { client, uiLocales: row.ui_locales });
    if (row.agent_client_id) await validateAgentRequest(env, row);
    else registeredUri(client, row.redirect_uri);
    if (env.SIGN_IN_ATTEMPT) env.SIGN_IN_ATTEMPT.clientId = client.id;
    return { row, client };
}
export function authorizationResponse(env, row, values, responseCookies = []) {
    const url = new URL(row.redirect_uri);
    for (const [key, value] of Object.entries({ ...values, state: row.state, iss: env.ISSUER })) url.searchParams.set(key, value);
    return redirect(url.href, responseCookies);
}
export function requireAuthorizationSession(row, session) {
    // prompt=login and max_age hold however the sign-in continues (the MFA and set-password pages included): the
    // session must be newer than the request, or than max_age. OIDC Core 3.1.2.1 treats max_age=0 as prompt=login.
    const created = row.expires_at - 1800000, authMs = session.auth_time * 1000;
    invariant((row.prompt !== 'login' && row.max_age !== 0) || authMs >= created - 1000, 'login_required', 'This app asked for a fresh sign-in. Sign in again.', 401);
    invariant(row.max_age == null || row.max_age === 0 || withinMaxAge(session.auth_time, row.max_age), 'login_required', 'This app asked for a recent sign-in. Sign in again.', 401);
    requireAuthorizationAccount(row, session.user_id);
}

export function requireAuthorizationAccount(row, userId) {
    // An id_token_hint named the person this app expects; nobody else may finish the request.
    invariant(row.hint_sub == null || row.hint_sub === userId, 'login_required', 'This app asked for a different account. Sign in as that person.', 401);
    invariant((!row.workspace_join || JSON.parse(row.workspace_join).user_id === userId) &&
        (!row.workspace_access || JSON.parse(row.workspace_access).user_id === userId),
        'access_denied', 'This sign-in request belongs to another account.', 403);
}
export async function completeAuthorization(env, request, id, session, responseCookies = [], { interactive = true } = {}) {
    const pending = await pendingRequest(env, request, id);
    const { row, client } = pending;
    requireMethod(client, session.method, session.google_hd, true);
    invariant(await sessionByHash(env, session.hash), 'access_denied', 'Account unavailable.', 403);
    requireAuthorizationSession(row, session);
    const report = async reason => {
        if (!env.SIGN_IN_ATTEMPT) await recordSignInRefusal(env, reason, {
            method: session.method, clientId: client.id, email: session.email, audit: true
        });
    };
    if (await appSignInBarred(env, session.email)) {
        await report('admin_address');
        throw signInRefusal('admin_address', session.email);
    }
    try {
        await admitSession(env, client, session);
    } catch (error) {
        if (error instanceof AppError && error.code === 'access_denied') {
            const step = !interactive ? null : await offerWorkspaceJoin(env, pending, session.user_id) ? 'workspace-join'
                : await offerWorkspaceAccess(env, pending, session) ? 'workspace-access' : null;
            if (step) return redirect(`${env.ISSUER}/${step}?request_id=${encodeURIComponent(row.id)}`, responseCookies);
            await report('not_invited');
            error.signInReason = 'not_invited';
            error.signInEmail = session.email;
        }
        throw error;
    }
    // The second factor sits in front of every code and every agent consent.
    const gate = await mfaGate(env, request, { client, session, row, agent: Boolean(row.agent_client_id) });
    if (gate) {
        invariant(interactive, 'interaction_required', 'A second factor is required.');
        return redirect(`${env.ISSUER}${gate}`, responseCookies);
    }
    if (row.agent_client_id) {
        await validateAgentRequest(env, row, session);
        return redirect(`${env.ISSUER}/agent/consent?request_id=${row.id}`, responseCookies);
    }
    const now = Date.now(), admission = admissionGuard('s.user_id', client.id);
    const live = `id=? AND browser_hash=? AND expires_at>?
        AND (workspace_join IS NULL OR json_extract(workspace_join,'$.user_id')=?)
        AND (workspace_access IS NULL OR json_extract(workspace_access,'$.user_id')=?)
        AND EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
            WHERE s.hash=? AND s.expires_at>? AND u.status='active' AND u.merged_into IS NULL AND ${admission.sql})`;
    const liveArgs = [id, row.browser_hash, now, session.user_id, session.user_id, session.hash, now, ...admission.args];
    if (row.email_link_move_id !== null) {
        const start = appStartUrl(env, client);
        const { meta } = await env.DB.prepare(`DELETE FROM auth_requests WHERE ${live} AND email_link_move_id=?`)
            .bind(...liveArgs, row.email_link_move_id).run();
        invariant(meta.changes === 1, 'invalid_request', 'Authorization request already completed.', 400, undefined, 'expired');
        if (start) start.searchParams.set('iss', env.ISSUER);
        return redirect(start?.href ?? `${env.ISSUER}/signed-in`, responseCookies);
    }
    const code = randomToken(), hash = await sha256(code);
    // Both statements execute as one D1 transaction. Concurrent completions can mint only one code.
    const results = await env.DB.batch([
        env.DB.prepare(`INSERT INTO codes(hash,client_id,redirect_uri,challenge,nonce,scope,session_hash,expires_at,auth_time,amr,mfa_at,method,google_hd,sid)
            SELECT ?,client_id,redirect_uri,challenge,nonce,scope,?,?,?,?,?,?,?,? FROM auth_requests
            WHERE ${live} AND email_link_move_id IS NULL`)
            .bind(hash, session.hash, Date.now() + 60000, session.auth_time, session.amr ?? null, session.mfa_at ?? null, session.method, session.google_hd ?? null, session.sid, ...liveArgs),
        env.DB.prepare('DELETE FROM auth_requests WHERE id=? AND EXISTS(SELECT 1 FROM codes WHERE hash=?)').bind(id, hash)
    ]);
    invariant(results[0].meta.changes === 1, 'invalid_request', 'Authorization request already completed.', 400, undefined, 'expired');
    return authorizationResponse(env, row, { code }, responseCookies);
}
