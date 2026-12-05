// OIDC Authorization Code + PKCE login, callback and logout handlers for Cloudflare Workers.
import {
    WorkerAuthError, cookieNameFor, formatCookie, fromB64Url, isIdentityError,
    normalizeVerifiedEmail, parseCookies, redirectResponse, sha256Hex, toB64Url, validateCookieName, validateReturnPath
} from './crypto.mjs';

const LOGIN_TX_TTL_MS = 10 * 60 * 1000;
const MAX_LOGIN_COOKIE_LEN = 3800;
const oidcEncoder = new TextEncoder();
const oidcDecoder = new TextDecoder('utf-8', { fatal: true });

export function createOidcHandlers({
    getClient,
    issuer,
    storage,
    sessions,
    cookiePrefix = 'app',
    cookieNames = {},
    defaultReturnTo = '/',
    postLogoutRedirectUri,
    requestProfile = false,
    storeIdToken = false,
    requireEmail = true,
    rejectDuplicateCookies = true,
    now = Date.now,
    onUser,
    syncUserWorkspaces
}) {
    const loginCookieName = cookieNames.login
        ? validateCookieName(cookieNames.login, sessions.secure, 'cookieNames.login')
        : cookieNameFor(`${cookiePrefix}_login`, sessions.useHostPrefix ?? sessions.secure);
    const normalizedIssuer = typeof issuer === 'string' ? issuer.replace(/\/$/, '') : null;
    const duplicatePolicy = rejectDuplicateCookies === 'all'
        ? true
        : (rejectDuplicateCookies === false ? false : [loginCookieName]);

    function acceptsJsonLogout(request) {
        const accept = request.headers.get('accept') || '';
        return /\bapplication\/json\b/i.test(accept) && !/\btext\/html\b/i.test(accept);
    }

    function jsonLogoutResponse(logoutUrl, setCookies) {
        const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        for (const value of setCookies) headers.append('set-cookie', value);
        return new Response(JSON.stringify({ ok: true, logoutUrl }), { status: 200, headers });
    }

    function loginCookie(value, maxAge = Math.floor(LOGIN_TX_TTL_MS / 1000)) {
        return formatCookie(loginCookieName, value, { maxAge, httpOnly: true, secure: sessions.secure, sameSite: 'Lax' });
    }

    function readPreviousTx(request) {
        try {
            const raw = parseCookies(request)[loginCookieName];
            if (!raw || raw.length >= MAX_LOGIN_COOKIE_LEN) return {};
            const parsed = JSON.parse(oidcDecoder.decode(fromB64Url(raw)));
            if (parsed.origin !== sessions.origin) return {};
            return {
                next: typeof parsed.next === 'string' ? validateReturnPath(parsed.next, sessions.origin, defaultReturnTo) : null,
                invite: typeof parsed.invite === 'string' ? parsed.invite : null
            };
        } catch {
            return {};
        }
    }

    async function handleLogin(request, options = {}) {
        const url = new URL(request.url);
        const retryParam = url.searchParams.get('retry');
        const retry = retryParam === 'same' || retryParam === 'other' ? retryParam : null;
        const kept = retry ? readPreviousTx(request) : {};
        const rawNext = options.returnTo ?? url.searchParams.get('next') ?? url.searchParams.get('returnTo') ?? kept.next ?? null;
        const next = validateReturnPath(rawNext, sessions.origin, defaultReturnTo);
        const invite = options.invite ?? url.searchParams.get('invite') ?? kept.invite ?? null;
        const profile = options.profile ?? requestProfile;

        const client = await getClient(request);
        const startOptions = {
            ...(profile ? { profile: true } : {}),
            ...(retry === 'other' ? { prompt: 'login' } : {}),
            ...(options.prompt ? { prompt: options.prompt } : {}),
            ...(options.loginHint ? { loginHint: options.loginHint } : {}),
            ...(options.method ? { method: options.method } : {}),
            ...(options.acrValues ? { acrValues: options.acrValues } : {}),
            ...(options.maxAge !== undefined ? { maxAge: options.maxAge } : {})
        };
        let started;
        try {
            started = await client.startLogin(startOptions);
        } catch (error) {
            if (isIdentityError(error)) {
                throw new WorkerAuthError(503, 'identity_unavailable', 'Identity service is unavailable. Try signing in again later.', { details: error.code });
            }
            throw error;
        }

        const tx = {
            state: started.state,
            nonce: started.nonce,
            codeVerifier: started.codeVerifier,
            next,
            origin: sessions.origin,
            ...(invite ? { invite } : {}),
            ...(profile ? { profile: true } : {})
        };
        const encoded = toB64Url(oidcEncoder.encode(JSON.stringify(tx)));
        if (encoded.length >= MAX_LOGIN_COOKIE_LEN) {
            throw new WorkerAuthError(400, 'login_request_too_long', 'Sign-in request exceeds maximum cookie size.');
        }
        await storage.putLoginTx(await sha256Hex(encoded), now() + LOGIN_TX_TTL_MS);
        return redirectResponse(started.url, [loginCookie(encoded)]);
    }

    async function handleCallback(request, options = {}) {
        const reqUrl = new URL(request.url);
        const raw = parseCookies(request, { rejectDuplicates: duplicatePolicy })[loginCookieName];
        if (!raw || raw.length >= MAX_LOGIN_COOKIE_LEN) {
            throw new WorkerAuthError(401, 'login_transaction_missing', 'Sign-in transaction is missing. Start again.');
        }
        // Single-use boundary: consume transaction before any upstream token exchange.
        const consumed = await storage.consumeLoginTx(await sha256Hex(raw), now());
        if (!consumed) {
            throw new WorkerAuthError(401, 'login_transaction_expired', 'Sign-in transaction expired or was already used. Start again.');
        }

        let tx;
        try {
            tx = JSON.parse(oidcDecoder.decode(fromB64Url(raw)));
        } catch {
            throw new WorkerAuthError(401, 'login_transaction_invalid', 'Sign-in transaction could not be decoded.');
        }
        if (!tx || tx.origin !== sessions.origin) {
            throw new WorkerAuthError(401, 'login_origin_mismatch', 'Sign-in origin does not match.');
        }
        if (normalizedIssuer) {
            const iss = reqUrl.searchParams.get('iss');
            if (iss !== normalizedIssuer) {
                throw new WorkerAuthError(401, 'invalid_issuer', 'Authorization response issuer mismatch.');
            }
        }

        const client = await getClient(request);
        let claims;
        let idToken;
        try {
            if (storeIdToken) {
                ({ claims, idToken } = await client.handleCallback(request.url, tx, { idToken: true }));
            } else {
                claims = await client.handleCallback(request.url, tx);
            }
        } catch (error) {
            const refused = isIdentityError(error) && error.code === 'access_denied';
            throw new WorkerAuthError(
                refused ? 403 : 401,
                refused ? 'access_denied' : 'callback_failed',
                refused ? 'This account is not permitted to sign in to this application.' : 'Sign-in callback could not be verified.',
                { details: { accountRefused: refused, identityCode: error?.code ?? null } }
            );
        }

        const { sub, email } = normalizeVerifiedEmail(claims, { requireEmail });
        const userState = await storage.getUserState(sub);
        if (userState && (userState.blocked || userState.deleted || userState.mergedInto)) {
            throw new WorkerAuthError(403, 'account_unavailable', 'This account is currently unavailable.');
        }

        let workspaces = null;
        if (typeof syncUserWorkspaces === 'function') {
            workspaces = await syncUserWorkspaces(sub, request);
        }

        const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 120) : null;
        let sessionData = null;
        if (typeof onUser === 'function') {
            const result = await onUser({
                sub,
                email,
                name,
                authoritativeName: tx.profile === true,
                sid: typeof claims.sid === 'string' ? claims.sid : null,
                authTime: Number.isInteger(claims.auth_time) ? claims.auth_time : null,
                invite: typeof tx.invite === 'string' ? tx.invite : null,
                claims,
                workspaces
            }, request);
            if (result && result.allowed === false) {
                throw new WorkerAuthError(403, result.code || 'admission_denied', result.message || 'This account is not admitted to this application.');
            }
            if (result && result.sessionData !== undefined) sessionData = result.sessionData;
        }

        const issued = await sessions.issueSession({
            sub,
            email,
            sid: typeof claims.sid === 'string' ? claims.sid : null,
            authTime: Number.isInteger(claims.auth_time) ? claims.auth_time : null,
            idToken,
            requireIdToken: storeIdToken,
            data: sessionData
        });

        const destination = validateReturnPath(options.returnTo ?? tx.next, sessions.origin, defaultReturnTo);
        return redirectResponse(destination, [loginCookie('', 0), ...issued.cookies]);
    }

    async function handleLogout(request, options = {}) {
        if (request.method.toUpperCase() !== 'POST') {
            return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } });
        }

        let formCsrf;
        const ctype = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (ctype === 'application/x-www-form-urlencoded' || ctype === 'multipart/form-data') {
            const form = await request.formData();
            const rawField = form.get('csrf') ?? form.get('_csrf');
            if (typeof rawField === 'string') formCsrf = rawField;
        }

        let session = null;
        try {
            session = await sessions.authenticateSession(request, {
                mutation: true,
                ...(formCsrf !== undefined ? { csrfToken: formCsrf } : {})
            });
        } catch (error) {
            // Never allow a cross-site request or duplicate-cookie smuggling attempt to terminate a stored session.
            if (error instanceof WorkerAuthError && (error.status === 403 || error.code === 'duplicate_cookie')) throw error;
            session = null;
        }

        let idTokenHint;
        if (session) {
            idTokenHint = (await sessions.unsealSessionIdToken(session)) || undefined;
            await storage.deleteSession(session.hash);
        }

        const returnUri = options.postLogoutRedirectUri ?? postLogoutRedirectUri;
        const wantsJson = options.json === true || (options.json !== false && acceptsJsonLogout(request));
        if (options.localOnly) {
            const target = returnUri || defaultReturnTo;
            return wantsJson
                ? jsonLogoutResponse(target, sessions.clearSessionCookies())
                : redirectResponse(target, sessions.clearSessionCookies());
        }

        let location = returnUri || defaultReturnTo;
        try {
            const client = await getClient(request);
            location = await client.logoutUrl({
                ...(idTokenHint ? { idTokenHint } : {}),
                ...(returnUri ? { postLogoutRedirectUri: returnUri } : {}),
                ...(options.state ? { state: options.state } : {})
            });
        } catch (error) {
            if (session) {
                throw new WorkerAuthError(503, 'identity_unavailable', 'Identity sign-out is unavailable. Your local session has ended.', { details: error?.code ?? null });
            }
        }
        return wantsJson
            ? jsonLogoutResponse(location, sessions.clearSessionCookies())
            : redirectResponse(location, sessions.clearSessionCookies());
    }

    return {
        loginCookieName,
        handleLogin,
        handleCallback,
        handleLogout
    };
}
