// Unit and negative tests for packages/imprim-worker OIDC login/callback/logout and 7-day session/CSRF middleware.
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, login } from './support/world.mjs';
import { createClient } from '../packages/imprim-client/index.mjs';
import {
    createWorkerAuth, createMemoryStorage, WorkerAuthError, validateReturnPath, sealJson, unsealJson, parseCookies
} from '../packages/imprim-worker/index.mjs';
import * as vendoredWorker from '../dist/imprim-worker.mjs';

const APP_ORIGIN = 'https://app.example';
const SEALING_SECRET = 'a'.repeat(64);

function makeClient(w) {
    return createClient({
        issuer: w.env.ISSUER,
        clientId: 'app',
        clientSecret: 'secret',
        redirectUri: `${APP_ORIGIN}/auth/callback`,
        fetch: (url, init) => w.call(new URL(url).pathname + new URL(url).search, init)
    });
}

function cookiePair(setCookies, name) {
    const line = setCookies.find(c => c.startsWith(`${name}=`));
    return line ? line.split(';')[0] : null;
}

function cookieValue(setCookies, name) {
    const pair = cookiePair(setCookies, name);
    return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null;
}

for (const [label, api] of [['source', { createWorkerAuth, createMemoryStorage }], ['vendored', vendoredWorker]]) {
    test(`imprim-worker (${label}): end-to-end OIDC PKCE login, callback, 7-day session + CSRF, and logout`, async t => {
        const w = await world(t);
        w.env.DB.db.prepare("UPDATE clients SET redirect_uris=?, post_logout_uris=? WHERE id='app'")
            .run(JSON.stringify([`${APP_ORIGIN}/auth/callback`, 'https://app.example/callback']), JSON.stringify([`${APP_ORIGIN}/signed-out`]));
        const signedIn = await login(w, t, 'alice@example.com');
        const userRow = w.env.DB.db.prepare('SELECT * FROM users WHERE email=?').get('alice@example.com');
        const storage = api.createMemoryStorage();
        const seenUsers = [];
        const auth = api.createWorkerAuth({
            client: makeClient(w),
            issuer: w.env.ISSUER,
            origin: APP_ORIGIN,
            storage,
            sealingSecret: SEALING_SECRET,
            storeIdToken: true,
            defaultReturnTo: '/dashboard',
            postLogoutRedirectUri: `${APP_ORIGIN}/signed-out`,
            onUser(info) {
                seenUsers.push(info);
                return { sessionData: { role: 'owner' } };
            }
        });

        // 1. Start login
        const startRes = await auth.handleRequest(new Request(`${APP_ORIGIN}/auth/login?next=/projects/42%3Ftab%3D1`));
        assert.equal(startRes.status, 303);
        assert.equal(startRes.headers.get('cache-control'), 'no-store');
        const loginCookies = startRes.headers.getSetCookie();
        const loginCookie = cookiePair(loginCookies, '__Host-app_login');
        assert.ok(loginCookie, 'sets __Host-app_login cookie');
        assert.match(loginCookies[0], /HttpOnly/);
        assert.match(loginCookies[0], /Secure/);
        assert.match(loginCookies[0], /SameSite=Lax/);

        // 2. Follow authorize redirect at Imprim with signed-in identity browser cookie
        const authorizeUrl = new URL(startRes.headers.get('location'));
        assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
        const authzRes = await w.call(authorizeUrl.pathname + authorizeUrl.search, { headers: { cookie: signedIn.cookie } });
        assert.equal(authzRes.status, 303);
        const callbackUrl = authzRes.headers.get('location');
        assert.ok(callbackUrl.startsWith(`${APP_ORIGIN}/auth/callback?`));

        // 3. Complete callback
        const cbRes = await auth.handleRequest(new Request(callbackUrl, { headers: { cookie: loginCookie } }));
        assert.equal(cbRes.status, 303);
        assert.equal(cbRes.headers.get('location'), '/projects/42?tab=1');
        assert.equal(seenUsers.length, 1);
        assert.equal(seenUsers[0].sub, userRow.id);
        assert.equal(seenUsers[0].email, 'alice@example.com');

        const cbCookies = cbRes.headers.getSetCookie();
        const sessionLine = cbCookies.find(c => c.startsWith('__Host-app_session='));
        const csrfLine = cbCookies.find(c => c.startsWith('__Host-app_csrf='));
        assert.match(sessionLine, /HttpOnly/);
        assert.match(sessionLine, /Max-Age=604800/);
        assert.match(sessionLine, /Secure/);
        assert.ok(csrfLine && !csrfLine.includes('HttpOnly'), 'CSRF cookie is readable by same-origin JS');

        const sessionCookie = cookiePair(cbCookies, '__Host-app_session');
        const csrfCookie = cookiePair(cbCookies, '__Host-app_csrf');
        const csrfValue = cookieValue(cbCookies, '__Host-app_csrf');
        const bothCookies = `${sessionCookie}; ${csrfCookie}`;

        // 4. Replay of the same callback + login cookie MUST fail (single-use boundary)
        await assert.rejects(
            () => auth.handleCallback(new Request(callbackUrl, { headers: { cookie: loginCookie } })),
            err => err.status === 401 && err.code === 'login_transaction_expired'
        );

        // 5. Authenticate safe GET request
        const session = await auth.requireSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: bothCookies } }));
        assert.equal(session.sub, userRow.id);
        assert.equal(session.email, 'alice@example.com');
        assert.deepEqual(session.data, { role: 'owner' });
        const unsealedIdToken = await auth.unsealSessionIdToken(session);
        assert.ok(unsealedIdToken && unsealedIdToken.split('.').length === 3, 'ID token sealed and unsealed cleanly');

        // 6. Mutation CSRF + Origin boundaries
        await assert.rejects(
            () => auth.requireSession(new Request(`${APP_ORIGIN}/api/write`, { method: 'POST', headers: { cookie: bothCookies, origin: APP_ORIGIN } })),
            err => err.status === 403 && err.code === 'csrf_invalid'
        );
        await assert.rejects(
            () => auth.requireSession(new Request(`${APP_ORIGIN}/api/write`, {
                method: 'POST',
                headers: { cookie: bothCookies, origin: 'https://evil.example', 'x-csrf-token': csrfValue }
            })),
            err => err.status === 403 && err.code === 'origin_mismatch'
        );
        await assert.rejects(
            () => auth.requireSession(new Request(`${APP_ORIGIN}/api/write`, {
                method: 'POST',
                headers: { cookie: bothCookies, 'sec-fetch-site': 'cross-site', 'x-csrf-token': csrfValue }
            })),
            err => err.status === 403 && err.code === 'origin_mismatch'
        );
        const authedWrite = await auth.requireSession(new Request(`${APP_ORIGIN}/api/write`, {
            method: 'POST',
            headers: { cookie: bothCookies, origin: APP_ORIGIN, 'x-csrf-token': csrfValue }
        }));
        assert.equal(authedWrite.sub, userRow.id);

        // 7. Logout refuses GET and rejects cross-site / bad CSRF POST without deleting session
        const getLogout = await auth.handleRequest(new Request(`${APP_ORIGIN}/auth/logout`, { method: 'GET' }));
        assert.equal(getLogout.status, 405);
        await assert.rejects(
            () => auth.handleLogout(new Request(`${APP_ORIGIN}/auth/logout`, {
                method: 'POST',
                headers: { cookie: bothCookies, origin: 'https://evil.example', 'x-csrf-token': csrfValue }
            })),
            err => err.status === 403 && err.code === 'origin_mismatch'
        );
        assert.ok(await auth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: bothCookies } })), 'session survives rejected cross-site logout');

        // 8. Valid POST logout with form CSRF deletes session, clears cookies, and redirects with id_token_hint
        const form = new URLSearchParams({ csrf: csrfValue });
        const logoutRes = await auth.handleLogout(new Request(`${APP_ORIGIN}/auth/logout`, {
            method: 'POST',
            headers: { cookie: bothCookies, origin: APP_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
            body: form.toString()
        }));
        assert.equal(logoutRes.status, 303);
        const logoutTarget = new URL(logoutRes.headers.get('location'));
        assert.equal(logoutTarget.origin, new URL(w.env.ISSUER).origin);
        assert.equal(logoutTarget.searchParams.get('id_token_hint'), unsealedIdToken);
        assert.equal(logoutTarget.searchParams.get('post_logout_redirect_uri'), `${APP_ORIGIN}/signed-out`);
        assert.equal(await auth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: bothCookies } })), null);
    });
}

test('imprim-worker OIDC negative boundaries: open redirects, unverified email, retry=other, devHttp, and fences', async t => {
    const w = await world(t);
    const storage = createMemoryStorage();

    // Open redirect refusals
    for (const bad of ['https://evil.example/x', '//evil.example', '/\\evil', '/%2fevil', '/path\nheader:1']) {
        assert.throws(() => validateReturnPath(bad, APP_ORIGIN), err => err instanceof WorkerAuthError && err.status === 400);
    }
    assert.equal(validateReturnPath('/ok?a=1#h', APP_ORIGIN), '/ok?a=1#h');

    // devHttp refused on non-localhost HTTP
    assert.throws(
        () => createWorkerAuth({ client: makeClient(w), origin: 'http://prod.example', devHttp: true, storage }),
        err => err.status === 503 && err.code === 'dev_http_forbidden'
    );
    const localAuth = createWorkerAuth({ client: makeClient(w), origin: 'http://127.0.0.1:8787', devHttp: true, storage });
    assert.equal(localAuth.cookieNames.session, 'app_session');

    // Unverified email refused on callback
    const fakeClient = {
        async startLogin() { return { url: 'https://id.example/authorize', state: 'st1', nonce: 'no1', codeVerifier: 'cv1' }; },
        async handleCallback() { return { sub: 'u_unverified', email: 'u@example.com', email_verified: false, sid: 's1', auth_time: 100 }; },
        async logoutUrl() { return 'https://id.example/logout'; }
    };
    const auth = createWorkerAuth({ client: fakeClient, issuer: 'https://id.example', origin: APP_ORIGIN, storage });
    const startRes = await auth.handleLogin(new Request(`${APP_ORIGIN}/auth/login?next=/home&invite=inv_1`));
    const loginCookie = cookiePair(startRes.headers.getSetCookie(), '__Host-app_login');

    // retry=other preserves next & invite and sets prompt=login
    let seenPrompt;
    const retryAuth = createWorkerAuth({
        client: {
            async startLogin(opts) { seenPrompt = opts.prompt; return { url: 'https://id.example/authorize', state: 'st2', nonce: 'no2', codeVerifier: 'cv2' }; },
            async handleCallback() { throw Object.assign(new Error('denied'), { name: 'IdentityError', code: 'access_denied' }); }
        },
        issuer: 'https://id.example',
        origin: APP_ORIGIN,
        storage
    });
    const retryRes = await retryAuth.handleLogin(new Request(`${APP_ORIGIN}/auth/login?retry=other`, { headers: { cookie: loginCookie } }));
    assert.equal(seenPrompt, 'login');
    const retryCookie = cookiePair(retryRes.headers.getSetCookie(), '__Host-app_login');
    await assert.rejects(
        () => retryAuth.handleCallback(new Request(`${APP_ORIGIN}/auth/callback?code=c&state=st2&iss=https://id.example`, { headers: { cookie: retryCookie } })),
        err => err.status === 403 && err.code === 'access_denied' && err.details?.accountRefused === true
    );

    // Unverified email rejected
    await assert.rejects(
        () => auth.handleCallback(new Request(`${APP_ORIGIN}/auth/callback?code=c&state=st1&iss=https://id.example`, { headers: { cookie: loginCookie } })),
        err => err.status === 401 && err.code === 'unverified_email'
    );

    // Sealed JSON rejects tampered AAD
    const sealed = await sealJson(SEALING_SECRET, { token: 'secret' }, 'aad-1');
    assert.deepEqual(await unsealJson(SEALING_SECRET, sealed, 'aad-1'), { token: 'secret' });
    await assert.rejects(() => unsealJson(SEALING_SECRET, sealed, 'aad-2'), err => err.code === 'invalid_sealed_value');

    // Logout fence blocks issueSession
    await storage.applyBackchannelEffect({ kind: 'logout', claims: { sid: 'sid-fenced', jti: 'j-fence-1', iat: Math.floor(Date.now() / 1000) } });
    await assert.rejects(
        () => auth.issueSession({ sub: 'u_1', email: 'u1@example.com', sid: 'sid-fenced', authTime: Math.floor(Date.now() / 1000) }),
        err => err.status === 401 && err.code === 'session_revoked'
    );
});

test('imprim-worker 0.2.0 ergonomics: custom cookieNames/hostPrefix, duplicate-cookie defense, requireEmail:false, JSON logout, hybrid issueSession, and injectable now()', async () => {
    // 1. Assay: hostPrefix: false and explicit cookieNames
    let clock = 1_750_000_000_000;
    const now = () => clock;
    const storage = createMemoryStorage();
    const fakeClient = {
        async startLogin() { return { url: 'https://id.example/authorize', state: 'st1', nonce: 'no1', codeVerifier: 'cv1' }; },
        async handleCallback(_url, _tx, opts) {
            const claims = { sub: 'u_zero_pii', email: 'unverified@example.com', email_verified: false, sid: 's_z', auth_time: Math.floor(clock / 1000) };
            return opts?.idToken ? { claims, idToken: 'h.p.s' } : claims;
        },
        async logoutUrl({ postLogoutRedirectUri } = {}) { return `https://id.example/logout?post=${encodeURIComponent(postLogoutRedirectUri || '')}`; }
    };

    const assayAuth = createWorkerAuth({
        client: fakeClient,
        issuer: 'https://id.example',
        origin: APP_ORIGIN,
        storage,
        cookiePrefix: 'assay',
        hostPrefix: false,
        cookieNames: { session: 'assay_session', csrf: 'assay_csrf' },
        sealingSecret: SEALING_SECRET,
        storeIdToken: true,
        requireEmail: false,
        postLogoutRedirectUri: `${APP_ORIGIN}/bye`,
        now
    });
    assert.deepEqual(assayAuth.cookieNames, { session: 'assay_session', csrf: 'assay_csrf', login: 'assay_login' });

    // __Host- cookieName rejected on non-HTTPS localhost
    assert.throws(
        () => createWorkerAuth({ client: fakeClient, origin: 'http://localhost:8787', devHttp: true, storage, cookieNames: { session: '__Host-bad' } }),
        err => err.status === 500 && err.code === 'configuration'
    );

    // 2. Pigeon: explicit issueSession() works without idToken even when storeIdToken: true; Prill: requireEmail: false allows email: null
    const hybrid = await assayAuth.issueSession({ sub: 'u_hybrid', data: { dev: true } });
    assert.equal(hybrid.session.email, null);
    assert.equal(hybrid.session.idTokenSealed, null);
    assert.match(hybrid.cookies[0], /^assay_session=.*HttpOnly.*Secure/);
    assert.match(hybrid.cookies[1], /^assay_csrf=.*Secure/);
    const hybridSessCookie = hybrid.cookies[0].split(';')[0];
    const hybridCsrfCookie = hybrid.cookies[1].split(';')[0];
    const hybridCsrf = decodeURIComponent(hybridCsrfCookie.split('=')[1]);

    // 3. Prill: duplicate auth cookie smuggling rejected by default (400 duplicate_cookie), while unrelated duplicates pass
    assert.throws(
        () => parseCookies(new Request(APP_ORIGIN, { headers: { cookie: 'a=1; a=2' } }), { rejectDuplicates: true }),
        err => err.status === 400 && err.code === 'duplicate_cookie'
    );
    await assert.rejects(
        () => assayAuth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, {
            headers: { cookie: `assay_session=evil; ${hybridSessCookie}` }
        })),
        err => err.status === 400 && err.code === 'duplicate_cookie'
    );
    const okUnrelatedDup = await assayAuth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, {
        headers: { cookie: `other=1; other=2; ${hybridSessCookie}` }
    }));
    assert.equal(okUnrelatedDup?.sub, 'u_hybrid');

    // Duplicate auth cookie on POST /auth/logout also fails closed with 400 without deleting session
    await assert.rejects(
        () => assayAuth.handleLogout(new Request(`${APP_ORIGIN}/auth/logout`, {
            method: 'POST',
            headers: { cookie: `assay_session=evil; ${hybridSessCookie}; ${hybridCsrfCookie}`, origin: APP_ORIGIN, 'x-csrf-token': hybridCsrf }
        })),
        err => err.status === 400 && err.code === 'duplicate_cookie'
    );

    // 4. Prill: zero-PII OIDC callback (requireEmail: false) drops unverified email rather than trusting it
    const startRes = await assayAuth.handleLogin(new Request(`${APP_ORIGIN}/auth/login?next=/ok`));
    const loginCookie = cookiePair(startRes.headers.getSetCookie(), 'assay_login');
    assert.ok(loginCookie);
    // Duplicate login cookie rejected on callback
    await assert.rejects(
        () => assayAuth.handleCallback(new Request(`${APP_ORIGIN}/auth/callback?code=c1&state=st1&iss=https://id.example`, {
            headers: { cookie: `assay_login=evil; ${loginCookie}` }
        })),
        err => err.status === 400 && err.code === 'duplicate_cookie'
    );
    let seenCallbackEmail = 'unset';
    const zeroPiiAuth = createWorkerAuth({
        client: fakeClient,
        issuer: 'https://id.example',
        origin: APP_ORIGIN,
        storage,
        cookiePrefix: 'assay',
        hostPrefix: false,
        cookieNames: { session: 'assay_session', csrf: 'assay_csrf' },
        sealingSecret: SEALING_SECRET,
        storeIdToken: true,
        requireEmail: false,
        onUser(u) { seenCallbackEmail = u.email; },
        now
    });
    const cbRes = await zeroPiiAuth.handleCallback(new Request(`${APP_ORIGIN}/auth/callback?code=c1&state=st1&iss=https://id.example`, {
        headers: { cookie: loginCookie }
    }));
    assert.equal(cbRes.status, 303);
    assert.equal(seenCallbackEmail, null, 'unverified email is never leaked when requireEmail: false');

    // 5. Pigeon: JSON logout when Accept: application/json (without text/html) returns 200 { ok, logoutUrl } + clearing cookies
    const jsonLogoutRes = await assayAuth.handleLogout(new Request(`${APP_ORIGIN}/auth/logout`, {
        method: 'POST',
        headers: {
            accept: 'application/json',
            cookie: `${hybridSessCookie}; ${hybridCsrfCookie}`,
            origin: APP_ORIGIN,
            'x-csrf-token': hybridCsrf
        }
    }));
    assert.equal(jsonLogoutRes.status, 200);
    assert.equal(jsonLogoutRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await jsonLogoutRes.json(), { ok: true, logoutUrl: `https://id.example/logout?post=${encodeURIComponent(`${APP_ORIGIN}/bye`)}` });
    const cleared = jsonLogoutRes.headers.getSetCookie();
    assert.ok(cleared.some(c => c.startsWith('assay_session=') && c.includes('Max-Age=0')));
    assert.ok(cleared.some(c => c.startsWith('assay_csrf=') && c.includes('Max-Age=0')));
    assert.equal(await assayAuth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: hybridSessCookie } })), null);

    // Browser form submit (Accept: text/html, application/json) still gets 303 redirect
    const s2 = await assayAuth.issueSession({ sub: 'u_form', email: 'f@example.com' });
    const formLogoutRes = await assayAuth.handleLogout(new Request(`${APP_ORIGIN}/auth/logout`, {
        method: 'POST',
        headers: {
            accept: 'text/html,application/xhtml+xml,application/json',
            cookie: `${s2.cookies[0].split(';')[0]}; ${s2.cookies[1].split(';')[0]}`,
            origin: APP_ORIGIN,
            'x-csrf-token': s2.csrf
        }
    }));
    assert.equal(formLogoutRes.status, 303);

    // 6. Touchstone: injectable now() controls deterministic session expiry & pruneExpired()
    const s3 = await assayAuth.issueSession({ sub: 'u_clock', email: 'clock@example.com' });
    const s3Cookie = s3.cookies[0].split(';')[0];
    assert.ok(await assayAuth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: s3Cookie } })));
    clock += 7 * 86400000 + 1;
    assert.equal(await assayAuth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: s3Cookie } })), null);
    await assayAuth.pruneExpired();
    assert.equal(await storage.getSession(s3.session.hash, 0), null);
});
