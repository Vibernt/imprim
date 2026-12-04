import { resourceMetadata, challengeHeader } from './resources.mjs';
import { createVerifier } from './jwt.mjs';
import { backchannelMethods, validateResourcePrefixes } from './backchannel.mjs';
import { verifyDpopProof } from './dpop.mjs';
import { workspaceMethods } from './workspaces.mjs';
// Zero-dependency OIDC relying-party client for Workers and Node 20+.
// `message` is always this package's own text. Server-supplied `error_description` is kept apart in `description`:
// it is untrusted input, so escape it before showing it.
export class IdentityError extends Error {
    constructor(code, message, description) { super(message || code); this.name = 'IdentityError'; this.code = code; if (description !== undefined) this.description = description; }
}
const fail = (code, message, description) => { throw new IdentityError(code, message, description); };
const describe = value => typeof value === 'string' ? value.slice(0, 500) : undefined;
// JWKS: refetched after 10 minutes, so an emergency key revocation takes effect quickly; if identity is unreachable,
// keys up to 24 hours old keep verifying.
export const JWKS_FRESH_MS = 600000, JWKS_STALE_MS = 86400000;
const bytes = value => new TextEncoder().encode(value);
const b64 = value => btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));
function unique(params) {
    for (const key of new Set(params.keys())) if (params.getAll(key).length !== 1) fail('invalid_response', `Duplicate ${key}.`);
}
function endpoint(value, issuer) {
    let url;
    try { url = new URL(value); } catch { fail('discovery', 'Invalid endpoint URL.'); }
    if (url.origin !== issuer.origin || url.username || url.password || url.hash) fail('discovery', 'Endpoint is outside issuer origin.');
    return url.href;
}
async function responseJson(response, code) {
    let data;
    try { data = await response.json(); } catch {
        await response.body?.cancel().catch(() => {});
        fail(code, 'Invalid JSON response.');
    }
    if (!response.ok) fail(typeof data?.error === 'string' && /^[a-z_]{1,64}$/.test(data.error) ? data.error : code, `Identity ${code} request failed (HTTP ${response.status}).`, describe(data?.error_description));
    return data;
}
export function createClient({ issuer, clientId, clientSecret, redirectUri, resourcePrefixes, timeoutMs = 10000, fetch: fetchOption } = {}) {
    let base, redirectTarget;
    try { base = new URL(issuer); } catch { fail('configuration', 'Invalid issuer.'); }
    if (base.protocol !== 'https:' || base.search || base.hash || base.username || base.password || (typeof clientId !== 'string' || !clientId) || (redirectUri !== undefined && (typeof redirectUri !== 'string' || !redirectUri)) || (clientSecret !== undefined && typeof clientSecret !== 'string')) fail('configuration', 'Invalid client configuration.');
    if (redirectUri !== undefined) {
        try { redirectTarget = new URL(redirectUri); } catch { fail('configuration', 'Invalid redirectUri.'); }
    }
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('configuration', 'Invalid timeoutMs.');
    validateResourcePrefixes(resourcePrefixes, fail);
    resourcePrefixes = resourcePrefixes?.slice();
    const issuerText = base.href.replace(/\/$/, '');
    const transport = fetchOption || globalThis.fetch;
    if (typeof transport !== 'function') fail('configuration', 'fetch is required.');
    // Every call refuses redirects: credentials are never forwarded. Cloudflare Workers reject the 'error' redirect
    // mode (0.8.2), so 'manual' is used and any redirect is a failure.
    const request = async (url, init = {}) => {
        let response;
        const signal = init.signal ?? AbortSignal.timeout(timeoutMs);
        try { response = await transport(url, { ...init, redirect: 'manual', signal }); }
        catch (error) { fail('network', `Identity request failed: ${error?.message || 'network error'}`); }
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
            await response.body?.cancel().catch(() => {});
            fail('network', `Identity request was redirected (HTTP ${response.status}).`);
        }
        return response;
    };
    let discoveryPromise, jwks, jwksAt = 0, jwksPromise, forceJwksPromise;
    async function discovery() {
        // A failed discovery is not cached: the next call tries again.
        if (!discoveryPromise) discoveryPromise = (async () => {
            const data = await responseJson(await request(`${issuerText}/.well-known/openid-configuration`), 'discovery');
            if (data.issuer !== issuerText || !data.id_token_signing_alg_values_supported?.includes('ES256') || !data.code_challenge_methods_supported?.includes('S256')) fail('discovery', 'Issuer metadata mismatch.');
            return { authorize: endpoint(data.authorization_endpoint, base), token: endpoint(data.token_endpoint, base), jwks: endpoint(data.jwks_uri, base), logout: endpoint(data.end_session_endpoint, base) };
        })();
        try { return await discoveryPromise; }
        catch (error) { discoveryPromise = undefined; throw error; }
    }
    async function fetchJwks() {
        const data = await responseJson(await request((await discovery()).jwks), 'jwks');
        if (!Array.isArray(data.keys)) fail('jwks', 'Invalid JWKS.');
        jwks = data.keys; jwksAt = Date.now();
        return jwks;
    }
    async function keys(force = false) {
        const age = Date.now() - jwksAt;
        if (!force && jwks && age < JWKS_FRESH_MS) return jwks;
        if (force) {
            if (!forceJwksPromise) forceJwksPromise = fetchJwks().finally(() => { forceJwksPromise = undefined; });
            return await forceJwksPromise;
        }
        if (!jwksPromise) jwksPromise = fetchJwks().finally(() => { jwksPromise = undefined; });
        try {
            return await jwksPromise;
        } catch (error) {
            // Outage: keep verifying with recent keys. A forced refresh (unknown kid) never falls back.
            if (!jwks || age >= JWKS_STALE_MS || !['network', 'jwks', 'discovery'].includes(error?.code)) throw error;
            return jwks;
        }
    }
    const verify = createVerifier({ keys, issuerText, clientId, resourcePrefixes, fail });
    return {
        ...backchannelMethods(verify, fail),
        ...workspaceMethods(workspaceRequest, fail),
        // acrValues / maxAge ask for a stronger or fresher sign-in (step-up); check claims.acr and auth_time after.
        async startLogin({ state, nonce, prompt, loginHint, method, acrValues, maxAge, profile } = {}) {
            if (!redirectUri) fail('configuration', 'redirectUri is required for login.');
            const values = { state: state ?? random(), nonce: nonce ?? random(), codeVerifier: random() };
            if (!values.state || !values.nonce || values.state.length > 512 || values.nonce.length > 512) fail('configuration', 'Invalid state or nonce.');
            if (method !== undefined && (typeof method !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(method))) fail('configuration', 'Invalid sign-in method.');
            if (acrValues !== undefined && (typeof acrValues !== 'string' || !/^[\x21-\x7e]+( [\x21-\x7e]+)*$/.test(acrValues))) fail('configuration', 'Invalid acrValues.');
            if (maxAge !== undefined && (!Number.isInteger(maxAge) || maxAge < 0)) fail('configuration', 'Invalid maxAge.');
            if (profile !== undefined && typeof profile !== 'boolean') fail('configuration', 'profile is true or false.');
            const challenge = b64(await crypto.subtle.digest('SHA-256', bytes(values.codeVerifier)));
            const url = new URL((await discovery()).authorize);
            const params = { client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: profile ? 'openid email profile' : 'openid email', state: values.state, nonce: values.nonce, code_challenge: challenge, code_challenge_method: 'S256' };
            if (prompt !== undefined) params.prompt = prompt;
            if (loginHint !== undefined) params.login_hint = loginHint;
            if (method !== undefined) params.method = method;
            if (acrValues !== undefined) params.acr_values = acrValues;
            if (maxAge !== undefined) params.max_age = String(maxAge);
            for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
            return { url: url.href, ...values };
        },
        async handleCallback(url, { state, nonce, codeVerifier } = {}, options = {}) {
            const { idToken: includeIdToken } = options;
            if (includeIdToken !== undefined && typeof includeIdToken !== 'boolean') fail('configuration', 'idToken must be a boolean.');
            if (!redirectUri) fail('configuration', 'redirectUri is required for login.');
            let callback;
            try { callback = new URL(url); } catch { fail('invalid_response', 'Invalid callback URL.'); }
            if (callback.origin + callback.pathname !== redirectTarget.origin + redirectTarget.pathname) fail('invalid_response', 'Callback URL mismatch.');
            unique(callback.searchParams);
            if (!state || !callback.searchParams.get('state') || callback.searchParams.get('state') !== state) fail('invalid_state', 'State mismatch.');
            // RFC 9207: discovery advertises iss in responses, so a response without it is refused (mix-up defence).
            if (callback.searchParams.get('iss') !== issuerText) fail('invalid_issuer', 'Authorization response issuer missing or mismatched.');
            if (callback.searchParams.has('error')) {
                const error = callback.searchParams.get('error');
                fail(/^[a-z_]{1,64}$/.test(error || '') ? error : 'invalid_response', 'Authorization failed.', describe(callback.searchParams.get('error_description') ?? undefined));
            }
            const code = callback.searchParams.get('code');
            if (!code || !nonce || !codeVerifier) fail('invalid_response', 'Missing code or login transaction.');
            const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier });
            const headers = { 'content-type': 'application/x-www-form-urlencoded' };
            if (clientSecret !== undefined) {
                const encoded = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
                headers.authorization = `Basic ${btoa(encoded)}`;
            } else form.set('client_id', clientId);
            const data = await responseJson(await request((await discovery()).token, { method: 'POST', headers, body: form }), 'token');
            const idToken = data.id_token;
            if (typeof idToken !== 'string') fail('invalid_response', 'Token response has no ID token.');
            const claims = await verify(idToken, { nonce });
            return includeIdToken ? { claims, idToken } : claims;
        },
        // A DPoP-bound token (cnf.jkt) needs `dpop: { proof, method, url }`; `requireDpop` refuses bearer tokens.
        // The result carries dpop_jti for the app to deduplicate.
        async verifyAccessToken(jwt, { audience, clockSkewSeconds, dpop, requireDpop = false } = {}) {
            const claims = await verify(jwt, { access: true, audience, clockSkewSeconds });
            if (!claims.cnf?.jkt) {
                if (requireDpop || dpop !== undefined) fail('invalid_token', 'A DPoP-bound token is required.');
                return claims;
            }
            if (!dpop) fail('invalid_dpop_proof', 'This token is DPoP-bound: send its proof.');
            return { ...claims, dpop_jti: await verifyDpopProof(dpop.proof, { accessToken: jwt, jkt: claims.cnf.jkt, method: dpop.method, url: dpop.url, clockSkewSeconds }, fail) };
        },
        protectedResourceMetadata: options => resourceMetadata(issuerText, options, fail),
        wwwAuthenticate,
        verifyIdToken: (jwt, { nonce, maxAge } = {}) => verify(jwt, { nonce, maxAge }),
        async logoutUrl({ idTokenHint, postLogoutRedirectUri, state } = {}) {
            const url = new URL((await discovery()).logout);
            url.searchParams.set('client_id', clientId);
            if (idTokenHint !== undefined) url.searchParams.set('id_token_hint', idTokenHint);
            if (postLogoutRedirectUri !== undefined) url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
            if (state !== undefined) url.searchParams.set('state', state);
            return url.href;
        },
        async inviteEmail(email) {
            if (typeof email !== 'string' || !email.includes('@')) fail('configuration', 'Invalid email.');
            return responseJson(await request(`${issuerText}/v1/invitations`, { method: 'POST', headers: { authorization: appCredentials('Invitations'), 'content-type': 'application/json' }, body: JSON.stringify({ email }) }), 'invitation');
        },
        async user(sub) {
            if (typeof sub !== 'string' || !sub) fail('configuration', 'A subject is required.');
            const query = new URLSearchParams({ sub });
            return responseJson(await request(`${issuerText}/v1/users?${query}`, {
                method: 'GET', headers: { authorization: appCredentials('The user profile') }
            }), 'user');
        },
        // The live agent grants on one of this app's resources, a page at a time: { grants, next_cursor }.
        async listGrants({ resource, workspace_id, sub, limit, cursor } = {}) {
            if (typeof resource !== 'string' || !resource.startsWith('https://')) fail('configuration', 'resource is an HTTPS URL.');
            if ((sub !== undefined && typeof sub !== 'string') || (cursor !== undefined && cursor !== null && typeof cursor !== 'string') ||
                (workspace_id !== undefined && (typeof workspace_id !== 'string' || !workspace_id)) ||
                (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200))) fail('configuration', 'Invalid grant list options.');
            const query = new URLSearchParams({ resource });
            if (workspace_id !== undefined) query.set('workspace_id', workspace_id);
            if (sub !== undefined) query.set('sub', sub);
            if (limit !== undefined) query.set('limit', String(limit));
            if (cursor) query.set('cursor', cursor);
            const data = await responseJson(await request(`${issuerText}/v1/grants?${query}`, { headers: { authorization: appCredentials('The grant list') } }), 'grants');
            if (!Array.isArray(data?.grants)) fail('grants', 'Invalid grant list.');
            return { grants: data.grants, next_cursor: typeof data.next_cursor === 'string' ? data.next_cursor : null };
        },
        // Revoke one agent grant on this app's resources; the agent's tokens stop and a revocation event follows.
        async revokeGrant(grantId) {
            if (typeof grantId !== 'string' || !grantId || grantId.length > 64) fail('configuration', 'Invalid grant id.');
            return responseJson(await request(`${issuerText}/v1/grants/revoke`, { method: 'POST', headers: { authorization: appCredentials('Revoking a grant'),
                'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_id: grantId }) }), 'revoke');
        },
        // RFC 7662 introspection of an agent access token for this app's resources. { active: false } when it is not live.
        async introspect(token, { tokenTypeHint } = {}) {
            if (typeof token !== 'string' || !token || token.length > 8192) fail('configuration', 'Invalid token.');
            const form = new URLSearchParams({ token });
            if (tokenTypeHint !== undefined) form.set('token_type_hint', tokenTypeHint);
            const data = await responseJson(await request(`${issuerText}/introspect`, { method: 'POST', headers: { authorization: appCredentials('Introspection'),
                'content-type': 'application/x-www-form-urlencoded' }, body: form }), 'introspection');
            if (typeof data?.active !== 'boolean') fail('introspection', 'Invalid introspection response.');
            return data;
        }
    };
    function appCredentials(what) {
        if (clientSecret === undefined) fail('configuration', `${what} requires a confidential client.`);
        return `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`;
    }
    async function workspaceRequest(method, path, body) {
        const headers = { authorization: appCredentials('The workspace API') };
        const init = { method, headers };
        if (body !== undefined) {
            headers['content-type'] = 'application/json';
            init.body = JSON.stringify(body);
        }
        return responseJson(await request(issuerText + path, init), 'workspaces');
    }
}

export const wwwAuthenticate = options => challengeHeader(options, fail);

// Use a long-lived createClient instance when shared discovery/JWKS caching is needed.
export const verifyLogoutToken = (token, options) => createClient(options).verifyLogoutToken(token, options);
export const verifyRevocationToken = (token, options) => createClient(options).verifyRevocationToken(token, options);
export const verifyWorkspaceEventToken = (token, options) => createClient(options).verifyWorkspaceEventToken(token, options);
export const verifyBackchannel = (form, options) => createClient(options).verifyBackchannel(form, options);
