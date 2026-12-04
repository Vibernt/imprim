import { logoutStatements, flushLogouts } from './backchannel.mjs';
import { getClient, registeredUri } from './clients.mjs';
import { assertOrigin, getSession, requireCsrf, cookie, SESSION_COOKIE, CSRF_COOKIE, cookies } from '../auth/session.mjs';
import { acceptsHtml, uniqueParams, readBody, redirect } from '../lib/http.mjs';
import { invariant } from '../lib/errors.mjs';
import { page } from '../pages/layout.mjs';
import { accountLine, result, hidden, button, linkButton } from '../pages/ui.mjs';
import { audit } from '../services/audit.mjs';
import { logoutHint } from './logout-hint.mjs';
import { realmName } from '../branding/app-identity.mjs';
import { t, useLocale } from '../i18n/index.mjs';
async function parameters(env, values, session) {
    if (values.id_token_hint) {
        const hint = await logoutHint(env, values.id_token_hint, session);
        invariant(!values.client_id || values.client_id === hint.aud, 'invalid_request', 'Logout client does not match hint.');
        values.client_id = hint.aud;
    }
    // Without an app (Imprim's own pages, or an app that sent only state) there is nowhere to return to, so no outside
    // address is ever reached: the person signs out and lands on /signed-out. state only travels with a return
    // address, so on its own it is dropped (RP-Initiated Logout 1.0, section 2); a return address is refused.
    if (!values.client_id) {
        invariant(!values.post_logout_redirect_uri, 'invalid_request', 'A return address needs the app’s client_id.');
        delete values.state;
        return { values, client: null };
    }
    const client = await getClient(env, values.client_id);
    // RP-Initiated Logout's ui_locales, like the authorization request's.
    useLocale(env, { client, uiLocales: values.ui_locales });
    if (values.post_logout_redirect_uri) registeredUri(client, values.post_logout_redirect_uri, 'post_logout_uris');
    invariant(!values.state || values.state.length <= 512, 'invalid_request', 'State too long.');
    return { values, client };
}
function destination(env, values) {
    if (!values.post_logout_redirect_uri) return env.ISSUER + '/signed-out';
    const url = new URL(values.post_logout_redirect_uri);
    if (values.state) url.searchParams.set('state', values.state);
    return url.href;
}
export async function logout(request, env, ctx) {
    const session = await getSession(request, env);
    const { values, client } = await parameters(env, request.method === 'GET' ? uniqueParams(new URL(request.url).searchParams) : await readBody(request, 'form'), session);
    if (request.method === 'GET') {
        if (!session) return redirect(destination(env, values));
        const fields = { client_id: values.client_id || '', post_logout_redirect_uri: values.post_logout_redirect_uri || '', state: values.state || '', id_token_hint: values.id_token_hint || '', csrf: cookies(request)[CSRF_COOKIE] || '' };
        return page(t(env, 'Sign out'), result('log-out', 'neutral', t(env, 'Sign out?'), t(env, 'You’ll sign out of {name} in this browser.', { name: realmName(env) })) + accountLine(env, session.email) +
            `<form method="post" action="/logout">${Object.entries(fields).map(([k, v]) => hidden(k, v)).join('')}${button(t(env, 'Sign out'), { variant: 'primary', size: 'lg', block: true })}</form>` +
            (values.client_id ? '' : linkButton(t(env, 'Stay signed in'), '/account', { variant: 'ghost', size: 'lg', block: true })),
            { client, formTargets: values.post_logout_redirect_uri ? [values.post_logout_redirect_uri] : [] });
    }
    // A stale browser form can only reach the local signed-out screen. It performs no logout or RP redirect.
    if (!session && acceptsHtml(request)) {
        assertOrigin(request, env);
        return redirect(env.ISSUER + '/signed-out');
    }
    await requireCsrf(request, env, session, values.csrf);
    return redirect(destination(env, values), await endIdentitySession(env, ctx, session));
}
export async function endIdentitySession(env, ctx, session, extra = []) {
    await env.DB.batch([...extra, ...logoutStatements(env, session.user_id, session.sid),
        // By sid: a fresh sign-in finishing at the same moment may already have moved it to a new token.
        env.DB.prepare('DELETE FROM sessions WHERE sid=? AND user_id=?').bind(session.sid, session.user_id),
        env.DB.prepare("INSERT INTO audit(event,actor,detail,created,realm_id) VALUES('sign_out',?,?,?,?)")
            .bind(session.user_id, JSON.stringify({ sid: session.sid }), Date.now(), env.REALM.id)]);
    ctx.waitUntil(flushLogouts(env).catch(() => audit(env, 'logout_dispatch_failed', null, { pending: true })));
    return [cookie(SESSION_COOKIE, '', 0), cookie(CSRF_COOKIE, '', 0, false)];
}
