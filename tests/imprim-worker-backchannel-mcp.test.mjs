// Unit and negative tests for imprim-worker back-channel webhook and protected-resource MCP middleware (Bearer + DPoP + role ∩ scope).
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentWorld, resource } from './support/agents.mjs';
import { createClient } from '../packages/imprim-client/index.mjs';
import { createWorkerAuth, createMemoryStorage, intersectScopes } from '../packages/imprim-worker/index.mjs';
import { deliverLogout, logoutStatements } from '../apps/server/src/oidc/backchannel.mjs';
import { deliverRevocation, revokeGrant } from '../apps/server/src/agents/revocation.mjs';

const APP_ORIGIN = 'https://app.example';
const ROLE_SCOPES = {
    owner: ['read', 'write', 'admin'],
    member: ['read', 'write'],
    viewer: ['read']
};

function makeClient(w) {
    return createClient({
        issuer: w.env.ISSUER,
        clientId: 'app',
        clientSecret: 'test-secret',
        redirectUri: `${APP_ORIGIN}/auth/callback`,
        resourcePrefixes: [`${APP_ORIGIN}/w/`],
        fetch: (url, init) => w.call(new URL(url).pathname + new URL(url).search, init)
    });
}

function b64u(buf) {
    return Buffer.from(buf).toString('base64url');
}

async function createDpopKeyAndProof(method, url, accessToken, jti = crypto.randomUUID()) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const jwk = { kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, y: pubJwk.y };
    const signProof = async (m, u, athToken, proofJti = jti) => {
        const header = { typ: 'dpop+jwt', alg: 'ES256', jwk };
        const payload = { jti: proofJti, htm: m.toUpperCase(), htu: u.split('?')[0].split('#')[0], iat: Math.floor(Date.now() / 1000) };
        if (athToken) {
            const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(athToken));
            payload.ath = b64u(hash);
        }
        const signingInput = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
        const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(signingInput));
        return `${signingInput}.${b64u(sig)}`;
    };
    return { jwk, signProof, initialProof: await signProof(method, url, accessToken, jti) };
}

test('imprim-worker backchannel handles real Imprim logout & revocation tokens, user events, replay, and HTTP limits', async t => {
    const w = await agentWorld(t);
    const storage = createMemoryStorage();
    const callbacks = { logouts: 0, revocations: 0, profiles: [], userEvents: [] };
    const auth = createWorkerAuth({
        client: makeClient(w),
        origin: APP_ORIGIN,
        storage,
        backchannel: {
            validateResource: res => res === resource,
            onLogout: () => { callbacks.logouts++; },
            onRevocation: () => { callbacks.revocations++; },
            onProfileRefresh: profile => { callbacks.profiles.push(profile); }
        }
    });

    // HTTP boundary negative tests
    assert.equal((await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, { method: 'GET' }))).status, 405);
    assert.equal((await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    }))).status, 415);
    assert.equal((await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x=' + 'a'.repeat(17000)
    }))).status, 413);
    assert.equal((await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'logout_token=not-a-jwt'
    }))).status, 400);

    // Issue a local session tied to Imprim's sid
    const issued = await auth.issueSession({ sub: w.user.id, email: w.user.email, sid: w.signed.session.sid, authTime: Math.floor(Date.now() / 1000) });
    const sessionCookie = issued.cookies[0].split(';')[0];
    assert.ok(await auth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: sessionCookie } })));

    // Create an agent grant BEFORE overriding globalThis.fetch for back-channel delivery
    const granted = await w.grant();
    const grantId = w.env.DB.db.prepare('SELECT id FROM agent_grants').get().id;

    // Real Imprim back-channel logout delivery -> handleBackchannel
    w.env.DB.db.prepare('UPDATE clients SET backchannel_uri=?').run(`${APP_ORIGIN}/auth/imprim/backchannel`);
    w.env.DB.db.prepare('INSERT INTO app_sessions VALUES(?,?,?,?)').run('app', w.user.id, w.signed.session.sid, Date.now());
    await w.env.DB.batch(logoutStatements(w.env, w.user.id));
    const logoutRow = w.env.DB.db.prepare('SELECT * FROM logout_outbox').get();
    let capturedLogoutBody = null;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
        capturedLogoutBody = init.body;
        return auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
            method: 'POST', headers: init.headers, body: init.body
        }));
    });
    await deliverLogout(w.env, { body: { type: 'human_logout', event_id: logoutRow.id } });
    assert.equal(callbacks.logouts, 1);
    assert.equal(await auth.authenticateSession(new Request(`${APP_ORIGIN}/api/me`, { headers: { cookie: sessionCookie } })), null, 'session deleted by back-channel logout');

    // Duplicate jti returns 204 without re-invoking onLogout
    const dupRes = await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: capturedLogoutBody
    }));
    assert.equal(dupRes.status, 204);
    assert.equal(callbacks.logouts, 1);

    // Real Imprim agent revocation delivery -> immediate grant denial
    await revokeGrant(w.env, grantId, w.user.id);
    const revRow = w.env.DB.db.prepare('SELECT * FROM agent_revocation_outbox').get();
    await deliverRevocation(w.env, { body: { type: 'agent_revocation', event_id: revRow.id } });
    assert.equal(callbacks.revocations, 1);
    assert.equal(await storage.isGrantDenied(grantId, w.user.id, resource, Date.now()), true);
    assert.ok(granted.tokens.access_token);

    // User lifecycle events + retryable 503 on transient JWKS failure
    const waitPromises = [];
    const ctx = { waitUntil: p => waitPromises.push(p) };
    let nextEvent = { kind: 'user', claims: { sub: 'u_9', jti: 'j-u1', event: 'user-updated', data: { fields: ['name'] }, toe: 1000, iat: 1000, exp: 2000 } };
    const syntheticAuth = createWorkerAuth({
        client: {
            async verifyBackchannel() {
                if (nextEvent instanceof Error) throw nextEvent;
                return nextEvent;
            },
            async user(sub) { return { sub, email: 'u9@example.com', email_verified: true, name: 'Updated Name' }; }
        },
        origin: APP_ORIGIN,
        storage,
        backchannel: { onProfileRefresh: p => callbacks.profiles.push(p) }
    });
    const uRes = await syntheticAuth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'event_token=x'
    }), ctx);
    assert.equal(uRes.status, 204);
    await Promise.all(waitPromises);
    assert.equal(callbacks.profiles.length, 1);
    assert.equal(callbacks.profiles[0].name, 'Updated Name');
    assert.equal((await storage.getUserState('u_9')).profileRefreshPending, false);

    // user-blocked terminates sessions & marks blocked; user-unblocked clears blocked
    const u9Sess = await syntheticAuth.issueSession({ sub: 'u_9', email: 'u9@example.com', authTime: 900 });
    nextEvent = { kind: 'user', claims: { sub: 'u_9', jti: 'j-u2', event: 'user-blocked', data: {}, toe: 1010, iat: 1010, exp: 2000 } };
    await syntheticAuth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'event_token=x'
    }));
    assert.equal((await storage.getUserState('u_9')).blocked, true);
    assert.equal(await syntheticAuth.authenticateSession(new Request(`${APP_ORIGIN}/x`, { headers: { cookie: u9Sess.cookies[0].split(';')[0] } })), null);

    nextEvent = { kind: 'user', claims: { sub: 'u_9', jti: 'j-u3', event: 'user-unblocked', data: {}, toe: 1020, iat: 1020, exp: 2000 } };
    await syntheticAuth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'event_token=x'
    }));
    assert.equal((await storage.getUserState('u_9')).blocked, false);

    // Transient network and unavailable errors return 503 so Imprim retries
    for (const code of ['jwks', 'temporarily_unavailable', 'unavailable']) {
        nextEvent = Object.assign(new Error(`${code} down`), { name: 'IdentityError', code });
        const errRes = await syntheticAuth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'event_token=x'
        }));
        assert.equal(errRes.status, 503, `expected 503 for ${code}`);
    }

    // Injectable now() drives backchannel replay/denial timestamps deterministically
    let bcClock = 1_760_000_000_000;
    const bcClockStorage = createMemoryStorage();
    const clockedAuth = createWorkerAuth({
        client: {
            async verifyBackchannel() {
                return { kind: 'revocation', claims: { grantId: 'g_clock', sub: 'u_c', resource, jti: 'j-clock-1', iat: Math.floor(bcClock / 1000) } };
            }
        },
        origin: APP_ORIGIN,
        storage: bcClockStorage,
        backchannel: { denialTtlMs: 60_000 },
        now: () => bcClock
    });
    const revClockRes = await clockedAuth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'revocation_token=x'
    }));
    assert.equal(revClockRes.status, 204);
    assert.equal(await bcClockStorage.isGrantDenied('g_clock', 'u_c', resource, bcClock + 30_000), true);
    assert.equal(await bcClockStorage.isGrantDenied('g_clock', 'u_c', resource, bcClock + 60_001), false);
});

test('imprim-worker MCP middleware: RFC 9728 metadata, Bearer + DPoP verification, replay denial, and role ∩ scope enforcement', async t => {
    const w = await agentWorld(t);
    const storage = createMemoryStorage();
    let currentRole = 'member';
    const metadataUrl = `${APP_ORIGIN}/.well-known/oauth-protected-resource/w/alpha/mcp`;

    const auth = createWorkerAuth({
        client: makeClient(w),
        origin: APP_ORIGIN,
        storage,
        mcp: {
            roleScopes: ROLE_SCOPES,
            dpopSigningAlgs: ['ES256'],
            resolveResource(req) {
                const path = new URL(req.url).pathname;
                if (path === '/.well-known/oauth-protected-resource/w/alpha/mcp' || path === '/w/alpha/mcp') {
                    return { resource, resourceMetadataUrl: metadataUrl, scopes: ['read', 'write'] };
                }
                return null;
            },
            resolveRole: () => currentRole
        }
    });

    // 1. RFC 9728 Protected Resource Metadata (defaults: public max-age=300, no CORS)
    const metaRes = await auth.handleRequest(new Request(metadataUrl));
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(metaRes.headers.get('access-control-allow-origin'), null);
    const meta = await metaRes.json();
    assert.equal(meta.resource, resource);
    assert.deepEqual(meta.authorization_servers, [w.env.ISSUER]);
    assert.deepEqual(meta.scopes_supported, ['read', 'write']);
    assert.deepEqual(meta.dpop_signing_alg_values_supported, ['ES256']);
    assert.equal((await auth.handleRequest(new Request(`${APP_ORIGIN}/.well-known/oauth-protected-resource/w/unknown/mcp`))).status, 404);

    // 1b. Configurable CORS, cacheControl, and custom headers on handleProtectedResourceMetadata (0.2.0)
    const corsMeta = await auth.handleProtectedResourceMetadata(new Request(metadataUrl), {
        cors: true,
        cacheControl: 'no-store',
        headers: { 'x-imprim-prm': '1' }
    });
    assert.equal(corsMeta.status, 200);
    assert.equal(corsMeta.headers.get('access-control-allow-origin'), '*');
    assert.equal(corsMeta.headers.get('cache-control'), 'no-store');
    assert.equal(corsMeta.headers.get('x-imprim-prm'), '1');

    const configuredMetaAuth = createWorkerAuth({
        client: makeClient(w),
        origin: APP_ORIGIN,
        storage,
        mcp: {
            cors: 'https://client.example',
            cacheControl: 'no-store',
            headers: { 'vary': 'Origin' },
            resolveResource: () => ({ resource, resourceMetadataUrl: metadataUrl, scopes: ['read'] })
        }
    });
    const configuredRes = await configuredMetaAuth.handleRequest(new Request(metadataUrl));
    assert.equal(configuredRes.headers.get('access-control-allow-origin'), 'https://client.example');
    assert.equal(configuredRes.headers.get('cache-control'), 'no-store');
    assert.equal(configuredRes.headers.get('vary'), 'Origin');

    // 2. Missing token -> 401 + WWW-Authenticate challenge
    await assert.rejects(
        () => auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`)),
        err => err.status === 401 && err.headers['www-authenticate'].includes(`resource_metadata="${metadataUrl}"`)
    );

    // 3. Real 60s ES256 Bearer token with scope "read write"
    const granted = await w.grant({ scope: 'read write' });
    const token = granted.tokens.access_token;

    const okCtx = await auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
        headers: { authorization: `Bearer ${token}` }
    }), { requiredScopes: 'write' });
    assert.equal(okCtx.sub, w.user.id);
    assert.equal(okCtx.role, 'member');
    assert.deepEqual([...okCtx.effectiveScopes].sort(), ['read', 'write']);

    // 4. Role ∩ scope enforcement: demote human to viewer -> write is stripped even though JWT has it!
    currentRole = 'viewer';
    await assert.rejects(
        () => auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
            headers: { authorization: `Bearer ${token}` }
        }), { requiredScopes: 'write' }),
        err => err.status === 403 && err.code === 'insufficient_scope' && err.headers['www-authenticate'].includes('error="insufficient_scope"')
    );
    const viewerCtx = await auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
        headers: { authorization: `Bearer ${token}` }
    }), { requiredScopes: 'read' });
    assert.deepEqual([...viewerCtx.effectiveScopes], ['read']);

    // 5. Non-member -> 403 membership_required
    currentRole = null;
    await assert.rejects(
        () => auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
            headers: { authorization: `Bearer ${token}` }
        })),
        err => err.status === 403 && err.code === 'membership_required'
    );
    currentRole = 'member';

    // 6. Wrong audience rejected with 401
    await assert.rejects(
        () => auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/other/mcp`, {
            headers: { authorization: `Bearer ${token}` }
        }), { resource: `${APP_ORIGIN}/w/other/mcp`, resourceMetadataUrl: metadataUrl }),
        err => err.status === 401 && err.code === 'invalid_token'
    );

    // 7. Revoked grant immediately rejected within 60s token lifetime
    await storage.applyBackchannelEffect({
        kind: 'revocation',
        claims: { grantId: okCtx.grantId, sub: w.user.id, resource, jti: 'rev-mcp-1', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60 }
    });
    await assert.rejects(
        () => auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
            headers: { authorization: `Bearer ${token}` }
        })),
        err => err.status === 401 && err.code === 'invalid_token'
    );

    // 8. Real DPoP-bound token + replay detection + Bearer scheme rejection
    const dpop = await createDpopKeyAndProof('POST', `${w.env.ISSUER}/token`, null, 'dpop-token-jti');
    const flow = await w.start({ scope: 'read' });
    const approved = await w.approve(flow);
    const code = new URL(approved.headers.get('location')).searchParams.get('code');
    const tokenRes = await w.form('/token', {
        grant_type: 'authorization_code', client_id: 'https://agent.example/client.json', resource,
        code, redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier
    }, '', { dpop: dpop.initialProof });
    assert.equal(tokenRes.status, 200, await tokenRes.clone().text());
    const dpopTokens = await tokenRes.json();
    assert.equal(dpopTokens.token_type, 'DPoP');
    const boundToken = dpopTokens.access_token;

    const apiProof = await dpop.signProof('GET', `${APP_ORIGIN}/w/alpha/mcp`, boundToken, 'dpop-api-jti-1');
    const dpopCtx = await auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
        method: 'GET',
        headers: { authorization: `DPoP ${boundToken}`, dpop: apiProof }
    }), { requiredScopes: 'read', requireDpop: true });
    assert.equal(dpopCtx.dpopJti, 'dpop-api-jti-1');

    // Replaying the exact same DPoP proof fails immediately!
    await assert.rejects(
        () => auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
            method: 'GET',
            headers: { authorization: `DPoP ${boundToken}`, dpop: apiProof }
        }), { requireDpop: true }),
        err => err.status === 401 && err.code === 'invalid_token'
    );

    // Sending a DPoP-bound token under Bearer scheme (even with fresh DPoP header) is refused
    const apiProof2 = await dpop.signProof('GET', `${APP_ORIGIN}/w/alpha/mcp`, boundToken, 'dpop-api-jti-2');
    await assert.rejects(
        () => auth.authenticateMcp(new Request(`${APP_ORIGIN}/w/alpha/mcp`, {
            method: 'GET',
            headers: { authorization: `Bearer ${boundToken}`, dpop: apiProof2 }
        })),
        err => err.status === 401 && err.code === 'invalid_token'
    );

    // intersectScopes unit check
    assert.deepEqual([...intersectScopes(['a', 'b'], 'b c a')].sort(), ['a', 'b']);
});
