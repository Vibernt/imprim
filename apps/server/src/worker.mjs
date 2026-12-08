import { isAdminDocument, webRequest, serveWeb, isShellResponse } from './web/serve.mjs';
import { viewer } from './api/viewer.mjs';
import { catalogueResponse } from './api/catalogue.mjs';
import { profileApi } from './api/profile.mjs';
import { accountAccessApi } from './api/account-access.mjs';
import { accountSecurityApi } from './api/account-security.mjs';
import { accountWorkspaceApi, accountWorkspaceApiPath } from './api/account-workspaces.mjs';
import { admin } from './admin/routes.mjs';
import { registerAgent } from './agents/registration.mjs';
import { machineApproval } from './machines/approval.mjs';
import { consent } from './agents/consent.mjs';
import { deviceAuthorization, devicePage } from './agents/device.mjs';
import { account } from './agents/account.mjs';
import { AppError } from './lib/errors.mjs';
import { acceptsHtml, json } from './lib/http.mjs';
import { realmFor, realmEnv } from './realms/realm.mjs';
import { describeDevice } from './lib/device.mjs';
import { limitAddress } from './auth/rate-limit.mjs';
import { requestMagic, verifyMagic } from './auth/magic.mjs';
import { loginPost } from './auth/login-post.mjs';
import { inspectMagic } from './auth/magic-link.mjs';
import { passwordSignIn } from './auth/password.mjs';
import { passwordPage } from './account/password.mjs';
import { mfaChallenge } from './auth/mfa-challenge.mjs';
import { mfaAccount } from './account/mfa.mjs';
import { accountAction } from './account/home.mjs';
import { exportAccount } from './account/export.mjs';
import { registrationOptions, register, assertionOptions, assertionVerify, removePasskey } from './webauthn/ceremonies.mjs';
import { passkeyScriptFor } from './webauthn/script.mjs';
import { providerStart, providerCallback } from './providers/upstream.mjs';
import { introspect, revoke, appGrants } from './machines/endpoints.mjs';
import { appUser } from './machines/users.mjs';
import { githubStart, githubCallback } from './auth/github-sign-in.mjs';
import { googleStart, googleCallback } from './auth/google-sign-in.mjs';
import { authorize } from './oidc/authorize.mjs';
import { token, userinfo } from './oidc/token.mjs';
import { discovery } from './oidc/discovery.mjs';
import { cachedJwks } from './oidc/keys.mjs';
import { logout } from './oidc/logout.mjs';
import { invite } from './services/invitations.mjs';
import { scheduled, queue } from './services/maintenance.mjs';
import { loginPage, signInScriptFor } from './pages/sign-in.mjs';
import { consoleCheckEmail, consoleLogin, consoleSignInScriptFor } from './pages/console-sign-in.mjs';
import { consoleDestination } from './pages/console-layout.mjs';
import { realmEntry } from './pages/realm-entry.mjs';
import { checkEmailPage, pendingSignupPage } from './pages/signup.mjs';
import { localCss, withBrand } from './pages/layout.mjs';
import { signedIn, signedOut, signInError } from './pages/status.mjs';
import { themeResponse } from './branding/theme.mjs';
import { startLocale, useConsoleLocale } from './i18n/index.mjs';
import { serveAsset } from './branding/assets.mjs';
import { workspaceApi, workspaceApiPath } from './workspaces/api.mjs';
import { workspaceJoin } from './workspaces/join.mjs';
import { workspaceAccess } from './workspaces/hosted-access.mjs';
import { switchAccount } from './auth/switch-account.mjs';
import { HTML_FORMS, lookUpSignIn, respondToRefusal } from './pages/request-refusal.mjs';
import { signInAttempt } from './auth/sign-in-refusals.mjs';
const PROVIDER_START = /^\/v1\/auth\/provider\/([a-z][a-z0-9-]{1,39})\/start$/, PROVIDER_CALLBACK = /^\/login\/provider\/([a-z][a-z0-9-]{1,39})\/callback$/;
async function route(request, env, ctx, url) {
    const key = `${request.method} ${url.pathname}`;
    if (key === 'GET /admin/login') return consoleLogin(request, env);
    if (key === 'POST /admin/login') return requestMagic(request, env, ctx, { consoleForm: true });
    if (key === 'GET /admin/check-email') return consoleCheckEmail(request, env);
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
        if (request.method === 'GET' && acceptsHtml(request) && !API_NAMESPACE.test(url.pathname) &&
            !isAdminDocument(url.pathname) && !webRequest(request, url.pathname)) return realmEntry(env, { notFound: true });
        return admin(request, env, ctx);
    }
    if (workspaceApiPath(request.method, url.pathname)) return workspaceApi(request, env, ctx, url);
    if (accountWorkspaceApiPath(url.pathname)) return accountWorkspaceApi(request, env, ctx, url);
    const brandAsset = request.method === 'GET' && /^\/assets\/brand\/([0-9a-f]{64})$/.exec(url.pathname);
    if (brandAsset) return serveAsset(env, brandAsset[1]);
    const start = request.method === 'GET' && PROVIDER_START.exec(url.pathname);
    if (start) return providerStart(request, env, start[1]);
    const callback = ['GET', 'POST'].includes(request.method) && PROVIDER_CALLBACK.exec(url.pathname);
    if (callback) return providerCallback(request, env, callback[1]);
    const catalogue = request.method === 'GET' && /^\/v1\/i18n\/([^/]+)\.json$/.exec(url.pathname);
    if (catalogue) return catalogueResponse(request, catalogue[1]);
    switch (key) {
        case 'GET /assets/local.css': return new Response(localCss, { headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
        case 'GET /assets/passkey.js': return new Response(passkeyScriptFor(url.searchParams.get('lang')), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
        case 'POST /v1/auth/passkey/options': return assertionOptions(request, env);
        case 'POST /v1/auth/passkey/verify': return assertionVerify(request, env, ctx);
        case 'POST /account/passkeys/options': return registrationOptions(request, env);
        case 'POST /account/passkeys/register': return register(request, env, ctx);
        case 'POST /account/passkeys/remove': return removePasskey(request, env, ctx);
        case 'GET /assets/console-sign-in.js': return new Response(consoleSignInScriptFor(url.searchParams.get('lang')), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
        case 'GET /assets/sign-in.js': return new Response(signInScriptFor(url.searchParams.get('lang')), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
        case 'GET /assets/sign-in-any-browser.js': return new Response(signInScriptFor(url.searchParams.get('lang'), true), { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
        case 'GET /.well-known/oauth-authorization-server':
        case 'GET /.well-known/openid-configuration': return json(discovery(env), 200, { 'access-control-allow-origin': '*' });
        case 'GET /.well-known/jwks.json': return json(await cachedJwks(env), 200, { 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
        case 'POST /register': return registerAgent(request, env);
        case 'POST /device_authorization': return deviceAuthorization(request, env);
        case 'GET /device': return devicePage(request, env);
        case 'GET /machine-client': case 'POST /machine-client': return machineApproval(request, env);
        case 'GET /agent/consent': case 'POST /agent/consent': return consent(request, env);
        case 'POST /switch-account': return switchAccount(request, env, ctx);
        case 'GET /workspace-access': case 'POST /workspace-access': return workspaceAccess(request, env);
        case 'GET /workspace-join': case 'POST /workspace-join': return workspaceJoin(request, env);
        case 'POST /account/revoke': return account(request, env, ctx);
        case 'GET /v1/me': return viewer(request, env);
        case 'GET /v1/account/profile': case 'POST /v1/account/profile': return profileApi(request, env, ctx, 'profile');
        case 'POST /v1/account/language': return profileApi(request, env, ctx, 'language');
        case 'POST /v1/account/email': return profileApi(request, env, ctx, 'email');
        case 'POST /v1/account/delete': return profileApi(request, env, ctx, 'delete');
        case 'GET /v1/account/sessions': case 'POST /v1/account/sessions': return accountAccessApi(request, env, ctx, 'sessions');
        case 'GET /v1/account/apps': case 'POST /v1/account/apps': return accountAccessApi(request, env, ctx, 'apps');
        case 'POST /v1/account/devices': return accountAccessApi(request, env, ctx, 'devices');
        case 'GET /v1/account/agents': case 'POST /v1/account/agents/revoke': return accountAccessApi(request, env, ctx, 'agents');
        case 'POST /v1/account/machine-clients/disable': return accountAccessApi(request, env, ctx, 'machine-disable');
        case 'POST /v1/account/machine-clients/renew': return accountAccessApi(request, env, ctx, 'machine-renew');
        case 'POST /v1/account/agents/label': return accountAccessApi(request, env, ctx, 'agent-label');
        case 'GET /v1/account/security': return accountSecurityApi(request, env, ctx, 'overview');
        case 'POST /v1/account/mfa/start': return accountSecurityApi(request, env, ctx, 'start');
        case 'POST /v1/account/mfa/confirm': return accountSecurityApi(request, env, ctx, 'confirm');
        case 'POST /v1/account/mfa/remove': return accountSecurityApi(request, env, ctx, 'remove');
        case 'POST /v1/account/mfa/recovery': return accountSecurityApi(request, env, ctx, 'recovery');
        case 'POST /v1/account/passkeys/options': return accountSecurityApi(request, env, ctx, 'passkey-options');
        case 'POST /v1/account/passkeys/register': return accountSecurityApi(request, env, ctx, 'passkey-register');
        case 'POST /v1/account/passkeys/rename': return accountSecurityApi(request, env, ctx, 'passkey-rename');
        case 'POST /v1/account/passkeys/remove': return accountSecurityApi(request, env, ctx, 'passkey-remove');
        case 'POST /v1/account/password': return accountSecurityApi(request, env, ctx, 'password');
        case 'GET /authorize': case 'POST /authorize': return authorize(request, env);
        case 'POST /token': return token(request, env, ctx);
        case 'GET /userinfo': case 'POST /userinfo': return userinfo(request, env);
        case 'GET /logout': case 'POST /logout': return logout(request, env, ctx);
        case 'POST /v1/invitations': return invite(request, env);
        case 'POST /introspect': return introspect(request, env);
        case 'POST /revoke': return revoke(request, env, ctx);
        case 'GET /v1/grants': case 'POST /v1/grants/revoke': return appGrants(request, env, ctx);
        case 'GET /v1/users': return appUser(request, env, url);
        case 'POST /v1/auth/magic/request': return requestMagic(request, env, ctx);
        case 'POST /v1/auth/magic/inspect': return inspectMagic(request, env);
        case 'POST /v1/auth/magic/verify': return verifyMagic(request, env, ctx);
        case 'POST /v1/auth/password': return passwordSignIn(request, env);
        case 'GET /account/password': case 'POST /account/password': return passwordPage(request, env, ctx);
        case 'GET /mfa': case 'POST /mfa': return mfaChallenge(request, env, ctx);
        case 'GET /account/mfa': case 'POST /account/mfa': return mfaAccount(request, env, ctx);
        case 'GET /account/export': return exportAccount(request, env);
        case 'POST /account/profile': case 'POST /account/sessions': case 'POST /account/apps': case 'POST /account/devices':
        case 'POST /account/email': case 'POST /account/language': case 'GET /account/email/confirm': case 'POST /account/email/confirm': case 'POST /account/delete':
            return accountAction(request, env, ctx);
        case 'POST /v1/auth/github/signup':
        case 'GET /v1/auth/github/start': return githubStart(request, env);
        case 'GET /auth/github/callback': return githubCallback(request, env);
        case 'POST /v1/auth/google/signup':
        case 'GET /v1/auth/google/start': return googleStart(request, env);
        case 'GET /login/google/callback': return googleCallback(request, env);
        case 'GET /login': return loginPage(request, env, url);
        case 'POST /login': return loginPost(request, env, ctx);
        case 'GET /check-email': return url.searchParams.has('request_id')
            ? checkEmailPage(request, env, url.searchParams.get('request_id')) : consoleCheckEmail(request, env);
        case 'GET /signup-pending': return pendingSignupPage(request, env, url.searchParams.get('request_id'));
        case 'GET /signed-in': return signedIn(request, env);
        case 'GET /signed-out': return signedOut(env);
        case 'GET /assets/theme.css': return themeResponse(env, url);
        case 'GET /error': {
            await lookUpSignIn(env, request, url);
            const expired = !env.SIGN_IN?.id && (!env.SIGN_IN?.app || env.SIGN_IN_EXPIRED);
            return signInError(request, env, new AppError(400, 'invalid_request', 'Authorization request required.',
                undefined, expired ? 'expired' : env.SIGN_IN?.id ? 'denied' : 'other_browser'), url.pathname, { expired });
        }
        default:
            if (webRequest(request, url.pathname)) return serveWeb(request, env, url);
            if (request.method === 'GET' && acceptsHtml(request) && !API_NAMESPACE.test(url.pathname)) return realmEntry(env, { notFound: true });
            throw new AppError(404, 'not_found', 'Endpoint not found.');
    }
}
// Public metadata is unlimited (and memoised); endpoints such as /token and /v1/users limit by the authenticated client
// inside the handler, because Worker-hosted apps share Cloudflare egress addresses (S2).
const unlimited = new Set(['GET /.well-known/openid-configuration', 'GET /.well-known/oauth-authorization-server', 'GET /.well-known/jwks.json',
    'GET /assets/local.css', 'GET /assets/console-sign-in.js', 'GET /assets/sign-in.js', 'GET /assets/sign-in-any-browser.js', 'GET /assets/passkey.js', 'GET /assets/theme.css', 'POST /token', 'GET /userinfo', 'POST /userinfo', 'POST /v1/invitations',
    'POST /introspect', 'POST /revoke', 'GET /v1/grants', 'POST /v1/grants/revoke', 'GET /v1/users']);
export function limiterFor(method, path) {
    if (unlimited.has(`${method} ${path}`) || workspaceApiPath(method, path)) return null;
    return (method === 'POST' && (path === '/admin/login' || path === '/login')) || path.startsWith('/v1/auth/') || path.startsWith('/login/provider/') || ['/auth/github/callback', '/login/google/callback'].includes(path) ? 'AUTH_LIMITER' : 'API_LIMITER';
}
const API_NAMESPACE = /^\/(?:v1(?:\/|$)|admin\/api(?:\/|$))/;
function applySecurityHeaders(response) {
    response.headers.set('x-content-type-options', 'nosniff');
    // same-origin, not no-referrer: under no-referrer browsers send `Origin: null` on HTML form POSTs, which the
    // strict Origin check (auth/session.mjs) refuses. Cross-origin navigations, such as redirects carrying OAuth
    // codes to apps, still send no referrer.
    response.headers.set('referrer-policy', 'same-origin');
    response.headers.set('strict-transport-security', 'max-age=31536000');
    return response;
}
export async function handleRequest(request, base, ctx) {
    const url = new URL(request.url);
    // A copy of a posted form, read only if its refusal becomes a page.
    const form = request.method === 'POST' && HTML_FORMS.has(url.pathname) && request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded') ? request.clone() : null;
    let env = base;
    try {
        // The host selects the realm before anything else; every module below reads the realm-scoped env.
        // REQUEST and CTX let sign-in record the device and send notices without threading them through every call;
        // SEEN is who the request's session belongs to, for the shell's account row (auth/session.mjs fills it).
        env = { ...realmEnv(base, await realmFor(base, url.origin)), REQUEST: describeDevice(request), CTX: ctx, SEEN: {} };
        // The page language, from the realm and Accept-Language; handlers add the app, ui_locales and the person.
        startLocale(env, request, url);
        env.SIGN_IN_ATTEMPT = signInAttempt(request.method, url.pathname);
        if (['/mfa', '/account/mfa'].includes(url.pathname) && request.method === 'GET' &&
            consoleDestination({ request_id: url.searchParams.get('request_id'), next: url.searchParams.get('next') })) {
            env.CONSOLE_SIGN_IN = true;
            useConsoleLocale(env);
        }
        const limiter = limiterFor(request.method, url.pathname);
        if (limiter) await limitAddress(env, request, limiter);
        const response = applySecurityHeaders(await route(request, env, ctx, url));
        return isShellResponse(response) ? response : await withBrand(response, env);
    } catch (error) {
        return applySecurityHeaders(await respondToRefusal(request, env, url, error, form));
    }
}
export default { fetch: handleRequest, async scheduled(event, env) { await scheduled(env, event); }, queue };
