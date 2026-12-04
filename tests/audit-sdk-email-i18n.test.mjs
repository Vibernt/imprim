import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { world } from './support/world.mjs';
import { d1Database } from './support/sqlite.mjs';
import { setup as choiceWorld, resource as productResource, claims as decodeClaims } from './support/agent-workspace-choice.mjs';
import { choice, machineWorld } from './support/workspace-machines.mjs';
import { dpopKey } from './support/machine-keys.mjs';
import { tHtml, catalogues } from '../apps/server/src/i18n/index.mjs';
import { respondToRefusal } from '../apps/server/src/pages/request-refusal.mjs';
import { composeEmail } from '../apps/server/src/services/email/send.mjs';
import { emailColors } from '../apps/server/src/services/email/render.mjs';
import { resolveLook } from '../apps/server/src/branding/look.mjs';
import { signAgentJwt } from '../apps/server/src/agents/grants.mjs';
import { createClient, IdentityError } from '../packages/imprim-client/index.mjs';
import probe from '../examples/mcp-probe/src/worker.mjs';
import { loopbackFlow } from '../examples/mcp-probe/agent/flows.mjs';
import { importSql } from '../scripts/import-users.mjs';
import { clientSeedSql } from '../scripts/seed-client.mjs';

const ISSUER = 'https://id.example.com';
const runScript = (script, ...args) => spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], { encoding: 'utf8' });

function applyTx(db, sql) {
    db.exec('BEGIN');
    try { db.exec(sql); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
}

// --- 1. tHtml & request-refusal i18n ---------------------------------------------------------------------------------

test('tHtml replaces numbered tags before interpolating vars so untrusted vars cannot inject or break tags', () => {
    const env = { I18N: { locale: 'en' } };
    const tagFn = inner => `<a href="/safe">${inner}</a>`;
    const injected = tHtml(env, 'Click <0>here</0> for {thing}.', { thing: '<0>evil</0>' }, [tagFn]);
    assert.equal(injected, 'Click <a href="/safe">here</a> for &lt;0&gt;evil&lt;/0&gt;.');
    const breakout = tHtml(env, 'Open <0>{label}</0> now.', { label: 'a</0><script>alert(1)</script><0>b' }, [tagFn]);
    assert.equal(breakout, 'Open <a href="/safe">a&lt;/0&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;0&gt;b</a> now.');
    const droppedTag = tHtml(env, 'Hello {x}', { x: '<1>should-stay-escaped</1>' }, [tagFn]);
    assert.equal(droppedTag, 'Hello &lt;1&gt;should-stay-escaped&lt;/1&gt;');
});

test('request-refusal translates /v1/me errors and unexpected 500 messages on people paths, keeping protocol paths English', async t => {
    const w = await world(t);
    const de = catalogues.get('de');
    const me401 = await w.call('/v1/me', { headers: { 'accept-language': 'de' } });
    assert.equal(me401.status, 401);
    assert.equal((await me401.json()).error_description, de['Sign in first.']);

    const makeEnv = () => ({ ...w.env, I18N: { locale: 'de' } });
    const people500 = await respondToRefusal(
        new Request(`${ISSUER}/v1/me`, { headers: { 'accept-language': 'de' } }),
        makeEnv(), new URL(`${ISSUER}/v1/me`), new Error('unexpected boom')
    );
    assert.equal(people500.status, 500);
    assert.equal((await people500.json()).error_description, de['The request could not be completed.']);

    const protocol500 = await respondToRefusal(
        new Request(`${ISSUER}/token`, { method: 'POST', headers: { 'accept-language': 'de' } }),
        makeEnv(), new URL(`${ISSUER}/token`), new Error('unexpected boom')
    );
    assert.equal(protocol500.status, 500);
    assert.equal((await protocol500.json()).error_description, 'The request could not be completed.');
});

// --- 2. Email system fixes -------------------------------------------------------------------------------------------

test('forced-theme emails never invert logos or attach unused assets', async t => {
    const w = await world(t);
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
    const jpg = Uint8Array.from([0xff, 0xd8, 0xff]);
    const store = (id, type, data) => w.env.DB.db.prepare('INSERT INTO brand_assets(id,realm_id,content_type,data,created) VALUES(?,?,?,?,0)').run(id, 'default', type, data);
    const lightId = 'a'.repeat(64), darkId = 'b'.repeat(64), markId = 'c'.repeat(64);
    store(lightId, 'image/png', png);
    store(darkId, 'image/jpeg', jpg);
    store(markId, 'image/png', png);

    // Forced dark with both logos: ONLY logo_dark attached and rendered visible (display:block, not display:none).
    const forcedDark = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` },
        branding: { name: 'Acme', logo_light: lightId, logo_dark: darkId, mark: markId, look: { theme: 'dark' } }
    });
    assert.deepEqual(forcedDark.attachments.map(a => a.contentId), ['logo-dark']);
    assert.match(forcedDark.html, /class="im-logo-dark" src="cid:logo-dark"[^>]*style="display:block;/);
    assert.ok(!forcedDark.html.includes('cid:logo-light'));
    assert.ok(!forcedDark.html.includes('mso-hide:all"><img class="im-logo-dark"'));

    // Forced dark with ONLY logo_light: NEVER renders dark-ink logo_light; falls back to mark or dot-matrix.
    const darkFallbackMark = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` },
        branding: { name: 'Acme', logo_light: lightId, mark: markId, look: { theme: 'dark' } }
    });
    assert.deepEqual(darkFallbackMark.attachments.map(a => a.contentId), ['brand-mark']);
    assert.ok(darkFallbackMark.html.includes('cid:brand-mark') && !darkFallbackMark.html.includes('cid:logo-light'));

    const darkFallbackDots = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` },
        branding: { name: 'Acme', logo_light: lightId, look: { theme: 'dark' } }
    });
    assert.equal(darkFallbackDots.attachments, undefined);
    assert.ok(darkFallbackDots.html.includes('class="im-dot"') && !darkFallbackDots.html.includes('cid:logo-light'));

    // Forced light with both logos: ONLY logo_light attached; no unused logo_dark.
    const forcedLight = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` },
        branding: { name: 'Acme', logo_light: lightId, logo_dark: darkId, look: { theme: 'light' } }
    });
    assert.deepEqual(forcedLight.attachments.map(a => a.contentId), ['logo-light']);
    assert.ok(forcedLight.html.includes('cid:logo-light') && !forcedLight.html.includes('cid:logo-dark'));

    // System theme with ONLY logo_dark: falls back cleanly to mark/dot-matrix without broken light logo.
    const systemOnlyDark = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` },
        branding: { name: 'Acme', logo_dark: darkId, look: { theme: 'system' } }
    });
    assert.equal(systemOnlyDark.attachments, undefined);
    assert.ok(systemOnlyDark.html.includes('class="im-dot"') && !systemOnlyDark.html.includes('cid:logo-'));
});

test('email from_name and reply_to use Cloudflare send_email format and neutralize header injection', async t => {
    const w = await world(t);
    const bareEnv = { ...w.env, EMAIL_FROM: 'signin@example.com', EMAIL_FROM_NAME: '', EMAIL_REPLY_TO: undefined };
    const bare = await composeEmail(bareEnv, { kind: 'account_deleted', to: 'p@example.com' });
    assert.equal(bare.from, 'signin@example.com');
    assert.equal(Object.hasOwn(bare, 'replyTo'), false);

    const configuredEnv = { ...w.env, EMAIL_FROM: 'signin@example.com', EMAIL_FROM_NAME: 'Acme Identity', EMAIL_REPLY_TO: 'help@acme.example' };
    const configured = await composeEmail(configuredEnv, { kind: 'account_deleted', to: 'p@example.com' });
    assert.deepEqual(configured.from, { email: 'signin@example.com', name: 'Acme Identity' });
    assert.equal(configured.replyTo, 'help@acme.example');

    const hostileEnv = {
        ...w.env,
        EMAIL_FROM: 'signin@example.com\r\nX-Evil: 1\0',
        EMAIL_FROM_NAME: 'Acme\r\nBcc: victim@example.com\u202e\0\u2028',
        EMAIL_REPLY_TO: 'support@acme.example\r\nCc: attacker@evil.example\u2029\u2066\0'
    };
    const safe = await composeEmail(hostileEnv, { kind: 'account_deleted', to: 'p@example.com' });
    const forbidden = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
    assert.ok(!forbidden.test(safe.from.email), JSON.stringify(safe.from.email));
    assert.ok(!forbidden.test(safe.from.name), JSON.stringify(safe.from.name));
    assert.ok(!forbidden.test(safe.replyTo), JSON.stringify(safe.replyTo));
});

test('email dead-end CTAs removed, signup_link approval copy accurate, and HTML polish applied', async t => {
    const w = await world(t);
    for (const kind of ['account_deleted', 'email_changed']) {
        const mail = await composeEmail(w.env, { kind, to: 'p@example.com', vars: { old: 'a@example.com', new: 'b@example.com' } });
        assert.ok(!mail.html.includes('Review your account'), `${kind} has no Review CTA`);
        assert.ok(!mail.text.includes('If this was not you') && !mail.html.includes('If this was not you'), `${kind} has no dead-end security link`);
    }

    const approvalEnv = { ...w.env, REALM: { ...w.env.REALM, signup: 'approval' } };
    const approvalMail = await composeEmail(approvalEnv, { kind: 'signup_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` }, anyBrowser: true });
    assert.ok(approvalMail.text.includes('The link works once, for 15 minutes, in any browser.'));
    assert.ok(!approvalMail.text.includes('signed in') && !approvalMail.html.includes('signed in'));

    const openEnv = { ...w.env, REALM: { ...w.env.REALM, signup: 'open' } };
    const openMail = await composeEmail(openEnv, { kind: 'signup_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` }, anyBrowser: true });
    assert.ok(openMail.text.includes('The browser that opens the link is the one signed in.'));

    // Polish: Outlook-safe button padding, preheader spacer, styled muted Help link.
    const { light } = emailColors(resolveLook());
    const polished = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` },
        branding: { name: 'Acme', support_email: 'help@acme.example' }
    });
    assert.ok(polished.html.includes('padding:12px 22px;mso-padding-alt:12px 22px'));
    assert.ok(polished.html.includes('&#8204;&nbsp;'));
    assert.ok(polished.html.includes(`<a class="im-muted" href="mailto:help@acme.example" style="color:${light.muted};text-decoration:underline">help@acme.example</a>`));

    const urlHelp = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', links: { link: `${ISSUER}/login#token=a` },
        branding: { name: 'Acme', support_url: 'https://acme.example/help' }
    });
    assert.ok(urlHelp.html.includes(`<a class="im-muted" href="https://acme.example/help" style="color:${light.muted};text-decoration:underline">https://acme.example/help</a>`));
});

// --- 3. packages/imprim-client fixes ---------------------------------------------------------------------------------

test('imprim-client validates redirectUri and timeoutMs up front, enforces timeout and cancels bodies', async () => {
    for (const bad of ['not-a-url', '/callback', '://broken'])
        assert.throws(() => createClient({ issuer: ISSUER, clientId: 'app', redirectUri: bad, fetch: async () => new Response() }),
            error => error instanceof IdentityError && error.code === 'configuration', bad);
    for (const bad of [0, -10, NaN, Infinity, '1000'])
        assert.throws(() => createClient({ issuer: ISSUER, clientId: 'app', timeoutMs: bad, fetch: async () => new Response() }),
            error => error instanceof IdentityError && error.code === 'configuration', String(bad));

    // Timeout enforcement via AbortSignal.timeout (keep a ref'd timer so Node 22's event loop stays alive until abort)
    const slowClient = createClient({
        issuer: ISSUER, clientId: 'app', clientSecret: 'secret', timeoutMs: 25,
        fetch: (_url, init) => new Promise((_resolve, reject) => {
            const keep = setTimeout(() => reject(new Error('timeout did not fire')), 5000);
            init.signal.addEventListener('abort', () => { clearTimeout(keep); reject(init.signal.reason); }, { once: true });
        })
    });
    await assert.rejects(slowClient.user('sub'), error => error instanceof IdentityError && error.code === 'network');

    // Body cancellation on redirect
    let redirectCancelled = false;
    const redirectClient = createClient({
        issuer: ISSUER, clientId: 'app', clientSecret: 'secret',
        fetch: async () => ({
            status: 302, ok: false, type: 'basic',
            body: { cancel: async () => { redirectCancelled = true; } }
        })
    });
    await assert.rejects(redirectClient.user('sub'), error => error instanceof IdentityError && error.code === 'network');
    assert.equal(redirectCancelled, true);

    // Body cancellation on malformed non-JSON response
    let jsonErrorCancelled = false;
    const brokenJsonClient = createClient({
        issuer: ISSUER, clientId: 'app', clientSecret: 'secret',
        fetch: async () => ({
            status: 502, ok: false, type: 'basic',
            json: async () => { throw new SyntaxError('not json'); },
            body: { cancel: async () => { jsonErrorCancelled = true; } }
        })
    });
    await assert.rejects(brokenJsonClient.user('sub'), error => error instanceof IdentityError && error.code === 'user');
    assert.equal(jsonErrorCancelled, true);
});

test('imprim-client startLogin accepts passkey and custom provider slugs, rejects malformed slugs', async t => {
    const w = await world(t);
    const client = createClient({
        issuer: w.env.ISSUER, clientId: 'app', redirectUri: 'https://app.example/callback',
        fetch: (url, init) => w.call(new URL(url).pathname + new URL(url).search, init)
    });
    for (const method of ['email', 'password', 'passkey', 'github', 'google', 'acme-sso', 'okta2']) {
        const { url } = await client.startLogin({ method });
        assert.equal(new URL(url).searchParams.get('method'), method);
    }
    for (const bad of ['', 'a', 'Passkey', '1abc', 'bad slug', 'a'.repeat(41), 123, null]) {
        await assert.rejects(client.startLogin({ method: bad }),
            error => error instanceof IdentityError && error.code === 'configuration', String(bad));
    }
});

test('imprim-client enforces DPoP unbound rejection, private JWK param rejection, bad URL, empty claims, metadata and JWKS dedup', async t => {
    const w = await world(t);
    let discoveryFetches = 0, jwksFetches = 0;
    const client = createClient({
        issuer: w.env.ISSUER, clientId: 'app', clientSecret: 'secret',
        fetch: async (url, init) => {
            const path = new URL(url).pathname;
            if (path.endsWith('/openid-configuration')) discoveryFetches++;
            if (path.endsWith('/jwks.json')) {
                jwksFetches++;
                await new Promise(r => setTimeout(r, 15));
            }
            return w.call(path + new URL(url).search, init);
        }
    });

    const now = Math.floor(Date.now() / 1000);
    const resource = 'https://app.example/mcp';
    const baseClaims = { iss: w.env.ISSUER, aud: resource, sub: 'person', client_id: 'agent', grant_id: 'g1', jti: 'j1', scope: 'read', iat: now, exp: now + 60 };
    const bearerJwt = await signAgentJwt(w.env, baseClaims);

    // Cold-start concurrent verification deduplicates to 1 discovery + 1 JWKS fetch.
    const verified = await Promise.all(Array.from({ length: 6 }, () => client.verifyAccessToken(bearerJwt, { audience: resource })));
    assert.equal(verified.length, 6);
    assert.equal(discoveryFetches, 1);
    assert.equal(jwksFetches, 1);

    // RFC 9449 §7.1: unbound Bearer token MUST be rejected if caller passes dpop option.
    const key = await dpopKey();
    const proof = await key.proof({ htu: resource, accessToken: bearerJwt });
    await assert.rejects(
        client.verifyAccessToken(bearerJwt, { audience: resource, dpop: { proof, method: 'POST', url: resource } }),
        error => error instanceof IdentityError && error.code === 'invalid_token'
    );

    // Bound token tests: private JWK params, non-object jwk, invalid target URL.
    const boundJwt = await signAgentJwt(w.env, { ...baseClaims, cnf: { jkt: key.jkt } });
    for (const priv of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']) {
        const badProof = await key.proof({ htm: 'POST', htu: resource, accessToken: boundJwt, header: { jwk: { ...key.jwk, [priv]: 'secret' } } });
        await assert.rejects(
            client.verifyAccessToken(boundJwt, { audience: resource, dpop: { proof: badProof, method: 'POST', url: resource } }),
            error => error instanceof IdentityError && error.code === 'invalid_dpop_proof', `private JWK param ${priv}`
        );
    }
    for (const badJwk of ['not-an-object', 42, ['kty'], null]) {
        const badProof = await key.proof({ htm: 'POST', htu: resource, accessToken: boundJwt, header: { jwk: badJwk } });
        await assert.rejects(
            client.verifyAccessToken(boundJwt, { audience: resource, dpop: { proof: badProof, method: 'POST', url: resource } }),
            error => error instanceof IdentityError && error.code === 'invalid_dpop_proof', `non-object jwk ${JSON.stringify(badJwk)}`
        );
    }
    const validProof = await key.proof({ htu: resource, accessToken: boundJwt });
    await assert.rejects(
        client.verifyAccessToken(boundJwt, { audience: resource, dpop: { proof: validProof, method: 'POST', url: 'not-a-valid-url' } }),
        error => error instanceof IdentityError && error.code === 'invalid_token'
    );

    // Empty string workspace_id / accountable_sub rejected.
    const emptyWsJwt = await signAgentJwt(w.env, { ...baseClaims, workspace_id: '' });
    await assert.rejects(client.verifyAccessToken(emptyWsJwt, { audience: resource }), error => error instanceof IdentityError && error.code === 'invalid_token');
    const emptyAccJwt = await signAgentJwt(w.env, { ...baseClaims, accountable_sub: '' });
    await assert.rejects(client.verifyAccessToken(emptyAccJwt, { audience: resource }), error => error instanceof IdentityError && error.code === 'invalid_token');

    // Optional dpopSigningAlgs in protectedResourceMetadata.
    assert.deepEqual(client.protectedResourceMetadata({ resource, scopes: ['read'], dpopSigningAlgs: ['ES256', 'EdDSA'] }), {
        resource, authorization_servers: [w.env.ISSUER], scopes_supported: ['read'], bearer_methods_supported: ['header'],
        dpop_signing_alg_values_supported: ['ES256', 'EdDSA']
    });
    for (const badAlgs of [[], ['HS256'], ['ES256', 'ES256'], 'ES256']) {
        assert.throws(() => client.protectedResourceMetadata({ resource, scopes: ['read'], dpopSigningAlgs: badAlgs }),
            error => error instanceof IdentityError && error.code === 'configuration', JSON.stringify(badAlgs));
    }

    // verifyWorkspaceEventToken & handleWorkspaceEvent
    const wsToken = await signAgentJwt(w.env, {
        iss: w.env.ISSUER, aud: 'app', jti: 'ws-evt-1', iat: now, exp: now + 300, toe: now,
        events: { [`${w.env.ISSUER}/events/workspace-updated`]: { workspace_id: 'ws_1', version: 2, name: 'Renamed' } }
    }, 'secevent+jwt');
    const wsClaims = await client.verifyWorkspaceEventToken(wsToken);
    assert.equal(wsClaims.event, 'workspace-updated');
    assert.equal(wsClaims.workspaceId, 'ws_1');
    assert.equal(wsClaims.sub, undefined);
    const wsHandled = await client.handleWorkspaceEvent(new Request('https://app.example/backchannel', {
        method: 'POST', body: new URLSearchParams({ workspace_token: wsToken })
    }));
    assert.deepEqual(wsHandled, wsClaims);
});

// --- 4. examples/mcp-probe fixes -------------------------------------------------------------------------------------

test('mcp-probe handles workspace events, rethrows transient errors as 500, scopes DPoP replay by (jkt,jti), checks machine role & request.method, and bounds streamed bodies', async t => {
    const w = await machineWorld(t);
    const DB = d1Database(new URL('../examples/mcp-probe/migrations/', import.meta.url));
    t.after(() => DB.db.close());
    let failIdentity = false;
    const env = {
        ORIGIN: 'https://app.example', ISSUER: w.env.ISSUER, CLIENT_ID: 'app',
        WORKSPACES: 'team-one', SCOPE: 'read', PRODUCT_RESOURCE: 'on', APP_SECRET: 'secret', DB,
        IDENTITY_FETCH: (url, init) => {
            if (failIdentity) throw new Error('upstream outage');
            const u = new URL(url);
            return w.call(u.pathname + u.search, init);
        }
    };
    t.mock.method(console, 'log', () => {});
    const call = (url, init = {}) => probe.fetch(new Request(url, init), env);

    // Workspace event (without sub) persists cleanly to events table with kind='workspace'.
    const now = Math.floor(Date.now() / 1000);
    const wsEventToken = await signAgentJwt(w.env, {
        iss: w.env.ISSUER, aud: 'app', jti: 'ws-jti-1', iat: now, exp: now + 300, toe: now,
        events: { [`${w.env.ISSUER}/events/workspace-updated`]: { workspace_id: 'ws_test', version: 3, name: 'Updated' } }
    }, 'secevent+jwt');
    const wsResp = await call('https://app.example/backchannel', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ workspace_token: wsEventToken }).toString()
    });
    assert.equal(wsResp.status, 204);
    const wsRow = DB.db.prepare('SELECT kind, sub, detail FROM events WHERE jti=?').get('ws-jti-1');
    assert.equal(wsRow.kind, 'workspace');
    assert.equal(wsRow.sub, null);
    assert.equal(JSON.parse(wsRow.detail).workspace_id, 'ws_test');

    // Transient identity outage during back-channel verification returns 500 (not 400).
    failIdentity = true;
    const outageResp = await call('https://app.example/backchannel', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ workspace_token: wsEventToken }).toString()
    });
    assert.equal(outageResp.status, 500);
    failIdentity = false;

    // Machine token: owner allowed, demoted member refused (403).
    const clientId = await w.approve();
    const issued = await w.token(clientId, choice);
    const { access_token: machineToken } = await issued.json();
    const rpc = (token, body, opts = {}) => call(opts.url ?? choice, {
        method: opts.method ?? 'POST',
        headers: { 'content-type': 'application/json', authorization: `${opts.scheme ?? 'Bearer'} ${token}`, ...opts.headers },
        ...(opts.method === 'GET' ? {} : { body: body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }) })
    });
    assert.equal((await rpc(machineToken)).status, 200);
    w.db.prepare("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND user_id=?").run('ws_test', w.owner.user.id);
    assert.equal((await rpc(machineToken)).status, 403);
    w.db.prepare("UPDATE workspace_members SET role='admin' WHERE workspace_id=? AND user_id=?").run('ws_test', w.owner.user.id);
    assert.equal((await rpc(machineToken)).status, 200);

    // DPoP: method mismatch on GET rejected with 401 (not 405), and dpop_seen scoped by (jkt, jti).
    const key1 = await dpopKey(), key2 = await dpopKey();
    const baseClaims = decodeClaims(machineToken);
    const token1 = await signAgentJwt(w.env, { ...baseClaims, cnf: { jkt: key1.jkt } });
    const token2 = await signAgentJwt(w.env, { ...baseClaims, cnf: { jkt: key2.jkt } });
    const postProof1 = await key1.proof({ htm: 'POST', htu: choice, accessToken: token1, jti: 'shared-jti' });
    // Using POST-signed proof on GET must fail DPoP check with 401 (not 405).
    assert.equal((await rpc(token1, null, { method: 'GET', scheme: 'DPoP', headers: { dpop: postProof1 } })).status, 401);
    // Same jti succeeds for key1, fails on replay for key1, AND succeeds for distinct key2!
    assert.equal((await rpc(token1, null, { scheme: 'DPoP', headers: { dpop: postProof1 } })).status, 200);
    assert.equal((await rpc(token1, null, { scheme: 'DPoP', headers: { dpop: postProof1 } })).status, 401);
    const postProof2 = await key2.proof({ htm: 'POST', htu: choice, accessToken: token2, jti: 'shared-jti' });
    assert.equal((await rpc(token2, null, { scheme: 'DPoP', headers: { dpop: postProof2 } })).status, 200);

    // Stream-bounded body reading rejects oversized streamed payload with 413 and cancels the stream early.
    let chunksPulled = 0, cancelled = false;
    const stream = new ReadableStream({
        pull(controller) {
            chunksPulled++;
            controller.enqueue(new Uint8Array(32768).fill(97));
            if (chunksPulled >= 20) controller.close();
        },
        cancel() { cancelled = true; }
    });
    const oversized = await probe.fetch(new Request(choice, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
        body: stream, duplex: 'half'
    }), env);
    assert.equal(oversized.status, 413);
    assert.equal(cancelled, true);
    assert.ok(chunksPulled <= 5, `expected early abort, pulled ${chunksPulled} chunks`);
});

test('mcp-probe loopbackFlow rejects missing or mismatched iss on callback (RFC 9207)', async t => {
    const realFetch = globalThis.fetch;
    let authUrl = '';
    t.mock.method(console, 'error', msg => {
        const match = String(msg).match(/https:\/\/id\.example\.com\/authorize\?\S+/);
        if (match) authUrl = match[0];
    });
    let tokenCalls = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, init);
        if (String(url).includes('/token')) tokenCalls++;
        return new Response('ok');
    });
    const server = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token` };
    const results = [];
    const check = (label, ok) => { results.push([label, ok]); return ok; };

    const flowPromise = loopbackFlow(server, 'https://app.example/mcp', 'https://app.example/agent/client.json', check);
    for (let i = 0; i < 50 && !authUrl; i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(authUrl, 'captured authorize URL');
    const parsed = new URL(authUrl);
    const callback = new URL(parsed.searchParams.get('redirect_uri'));
    callback.searchParams.set('state', parsed.searchParams.get('state'));
    callback.searchParams.set('code', 'fake-code');
    callback.searchParams.set('iss', 'https://evil.example');
    const cbRes = await realFetch(callback);
    assert.equal(cbRes.status, 200);
    const out = await flowPromise;
    assert.equal(out, null);
    assert.equal(tokenCalls, 0, 'token endpoint never called on iss mismatch');
    assert.ok(results.some(([label, ok]) => label.includes('issuer') && ok === false));
});

// --- 5. Scripts fixes ------------------------------------------------------------------------------------------------

test('import-users refuses cross-realm id collision instead of corrupting the other realm', t => {
    const d1 = d1Database();
    t.after(() => d1.db.close());
    d1.db.exec("INSERT INTO realms(id,issuer,display_name,created) VALUES('other','https://other.example','Other',0)");
    const data = {
        principals: [{ id: 'shared-id', email: 'alice@example.com', created_at: 100 }],
        principal_identities: []
    };
    d1.db.exec(importSql(data, 'default'));
    const collision = {
        principals: [{ id: 'shared-id', email: 'attacker@evil.example', created_at: 200 }],
        principal_identities: []
    };
    assert.throws(() => applyTx(d1.db, importSql(collision, 'other')), /NOT NULL constraint failed: users\.realm_id/);
    const existing = d1.db.prepare("SELECT realm_id, email FROM users WHERE id='shared-id'").get();
    assert.deepEqual({ ...existing }, { realm_id: 'default', email: 'alice@example.com' });
});

test('seed-client supports --realm, guards initiate_login_uri against issuer login, and audits creation', async t => {
    const w = await world(t), db = w.env.DB.db;
    db.exec("INSERT INTO realms(id,issuer,display_name,created) VALUES('acme','https://id.acme.test','Acme',0)");
    const dir = mkdtempSync(join(tmpdir(), 'imprim-seed-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cfgFile = join(dir, 'client.json');
    const baseCfg = {
        id: 'acme-app', secret_hash: null, redirect_uris: ['https://app.acme.test/callback'],
        sign_in_methods: ['email'], initiate_login_uri: 'https://app.acme.test/login'
    };
    writeFileSync(cfgFile, JSON.stringify(baseCfg));
    const seeded = runScript('seed-client', cfgFile, '--realm', 'acme');
    assert.equal(seeded.status, 0, seeded.stderr);
    applyTx(db, seeded.stdout);
    assert.equal(db.prepare("SELECT realm_id FROM clients WHERE id='acme-app'").get().realm_id, 'acme');
    const auditRow = db.prepare("SELECT event, actor, target, realm_id FROM audit WHERE event='admin_client_create' AND target='acme-app'").get();
    assert.deepEqual({ ...auditRow }, { event: 'admin_client_create', actor: 'operator-cli', target: 'acme-app', realm_id: 'acme' });

    // Reject initiate_login_uri pointing to issuer login at generation time (with --issuer) AND at DB apply time (without --issuer).
    const badCfg = {
        id: 'loop-app', secret_hash: null, redirect_uris: ['https://id.acme.test/callback'],
        sign_in_methods: ['email'], initiate_login_uri: 'https://id.acme.test/login'
    };
    assert.throws(() => clientSeedSql(badCfg, { realm: 'acme', issuer: 'https://id.acme.test' }), /reserved/);
    const applyGuarded = clientSeedSql(badCfg, { realm: 'acme' });
    assert.throws(() => applyTx(db, applyGuarded), /admin_assertions/);
    assert.equal(db.prepare("SELECT 1 FROM clients WHERE id='loop-app'").get(), undefined);
});

test('realm.mjs supports --version on update, enforces requireChange, rejects control chars in display_name and emits audit', async t => {
    const w = await world(t), db = w.env.DB.db;
    const dir = mkdtempSync(join(tmpdir(), 'imprim-realm-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'realm.json');

    // Control characters / newlines in display_name rejected.
    for (const badName of ['Acme\nEvil', 'Acme\rCorp', 'Acme\0', 'Acme\u202e']) {
        writeFileSync(file, JSON.stringify({ id: 'beta', issuer: 'https://id.beta.test', display_name: badName }));
        const res = runScript('realm', file);
        assert.equal(res.status, 1);
        assert.equal(res.stdout, '');
    }

    // --version rejected on create (update != true).
    writeFileSync(file, JSON.stringify({ id: 'beta', issuer: 'https://id.beta.test', display_name: 'Beta' }));
    assert.equal(runScript('realm', file, '--version', '0').status, 1);

    // Create succeeds and writes audit row.
    const created = runScript('realm', file);
    assert.equal(created.status, 0, created.stderr);
    applyTx(db, created.stdout);
    assert.equal(db.prepare("SELECT event FROM audit WHERE realm_id='beta' AND target='beta'").get().event, 'admin_realm_create');

    // Update with wrong version fails via requireChange (admin_assertions); right version succeeds and audits.
    writeFileSync(file, JSON.stringify({ id: 'beta', issuer: 'https://id.beta.test', display_name: 'Beta Updated', update: true }));
    const wrongVer = runScript('realm', file, '--version', '99');
    assert.equal(wrongVer.status, 0, wrongVer.stderr);
    assert.throws(() => applyTx(db, wrongVer.stdout), /admin_assertions/);
    assert.equal(db.prepare("SELECT display_name FROM realms WHERE id='beta'").get().display_name, 'Beta');

    const rightVer = runScript('realm', file, '--version', '0');
    assert.equal(rightVer.status, 0, rightVer.stderr);
    applyTx(db, rightVer.stdout);
    assert.equal(db.prepare("SELECT display_name, version FROM realms WHERE id='beta'").get().display_name, 'Beta Updated');
    assert.equal(db.prepare("SELECT version FROM realms WHERE id='beta'").get().version, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM audit WHERE realm_id='beta' AND event='admin_realm_update'").get().n, 1);

    // Update for nonexistent realm fails via requireChange even without --version.
    writeFileSync(file, JSON.stringify({ id: 'missing', issuer: 'https://id.missing.test', display_name: 'Missing', update: true }));
    const missing = runScript('realm', file);
    assert.equal(missing.status, 0, missing.stderr);
    assert.throws(() => applyTx(db, missing.stdout), /admin_assertions/);
});

test('import-workspaces guards personal_owner with realm_id directly in the INSERT INTO workspaces statement', async t => {
    const w = await world(t), db = w.env.DB.db;
    db.exec("INSERT INTO realms(id,issuer,display_name,created) VALUES('foreign','https://foreign.example','Foreign',0)");
    db.exec("INSERT INTO users(id,realm_id,email,created) VALUES('foreign-user','foreign','f@example.com',0)");
    const dir = mkdtempSync(join(tmpdir(), 'imprim-ws-import-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'in.json');
    writeFileSync(file, JSON.stringify({
        products: { notes: [{ name: 'Personal', kind: 'personal', members: [{ sub: 'foreign-user', role: 'owner' }], invitations: [] }] }
    }));
    const res = runScript('import-workspaces', file, '--realm', 'default');
    assert.equal(res.status, 0, res.stderr);
    const workspaceInsert = res.stdout.split('\n').find(line => line.startsWith('INSERT INTO workspaces('));
    assert.match(workspaceInsert, /SELECT id FROM users WHERE realm_id='default' AND id='foreign-user'/);
    // Applying ONLY the INSERT INTO workspaces statement must fail because personal_owner resolves to NULL!
    assert.throws(() => db.exec(workspaceInsert), /CHECK constraint failed/);
});

test('email-preview renders every kind in every language with zero undefined or unresolved placeholders', t => {
    const dir = mkdtempSync(join(tmpdir(), 'imprim-email-preview-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const res = runScript('email-preview', dir);
    assert.equal(res.status, 0, res.stderr);
    const files = readdirSync(dir).filter(f => f.endsWith('.html') || f.endsWith('.txt'));
    assert.ok(files.length > 50);
    for (const file of files) {
        if (file === 'index.html') continue;
        const content = readFileSync(join(dir, file), 'utf8');
        assert.ok(!content.includes('undefined'), `undefined leaked in ${file}`);
        assert.ok(!/\{[a-z][a-z0-9_]*\}/i.test(content), `unresolved placeholder leaked in ${file}`);
    }
});
