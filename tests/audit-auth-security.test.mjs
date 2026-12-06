// Deep audit hardening tests: security headers on errors, trusted-device SSO/multi-app/suppression,
// max_age=0 conformance, passkey atomic freshness & cross-session challenges, code claim snapshots,
// password lockout & route check ordering & degraded Turnstile audit, OIDC provider SSRF/JWKS/iat,
// new-device alert recipient locale, GitHub bounded JSON 502s, cachedJwks hints, and allowed_domains copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../apps/server/src/worker.mjs';
import { world, begin, login, turnstile, cookieJar, basic } from './support/world.mjs';
import { enrolMfa, adminLogin } from './support/admin.mjs';
import { authenticator } from './support/webauthn.mjs';
import { agentWorld } from './support/agents.mjs';
import { merge, cookieValue, claims as jwtClaims, codeAt } from './support/reauthentication.mjs';
import { sha256 } from '../apps/server/src/lib/crypto.mjs';
import { hashPassword } from '../apps/server/src/auth/password-hash.mjs';
import { PASSWORD_FAILURE_LIMIT } from '../apps/server/src/auth/rate-limit.mjs';
import { forgetRealms, validateRealmConfig } from '../apps/server/src/realms/realm.mjs';
import { githubProfile } from '../apps/server/src/auth/github-profile.mjs';
import { ownIdToken } from '../apps/server/src/oidc/logout-hint.mjs';
import { addPasskey } from '../apps/server/src/webauthn/ceremonies.mjs';
import { sessionByHash } from '../apps/server/src/auth/session.mjs';

const form = (w, path, body, cookie) => w.call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie },
    body: new URLSearchParams(body)
});
const csrfOf = jar => jar.match(/__Host-vi_csrf=([^;]+)/)[1];
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const GOOD_PW = 'correct horse battery staple';

function assertSecurityHeaders(response, label = '') {
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff', `${label} nosniff`);
    assert.equal(response.headers.get('referrer-policy'), 'same-origin', `${label} referrer-policy`);
    assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000', `${label} hsts`);
}

// 1. Error response security headers
test('error responses (JSON, HTML, unknown realm, and 500) carry security headers', async t => {
    const w = await world(t);
    const json404 = await w.call('/v1/does-not-exist');
    assert.equal(json404.status, 404);
    assertSecurityHeaders(json404, 'json 404');

    const json401 = await w.call('/v1/me');
    assert.equal(json401.status, 401);
    assertSecurityHeaders(json401, 'json 401');

    const html400 = await w.call('/authorize?client_id=unknown', { headers: { accept: 'text/html' } });
    assert.equal(html400.status, 400);
    assertSecurityHeaders(html400, 'html 400');

    const html401 = await w.call('/account/mfa', { headers: { accept: 'text/html' } });
    assert.equal(html401.status, 401);
    assertSecurityHeaders(html401, 'html 401');

    const unknownHost = await worker.fetch(new Request('https://unknown.example/v1/me'), w.env, { waitUntil() {} });
    assert.equal(unknownHost.status, 404);
    assertSecurityHeaders(unknownHost, 'unknown realm 404');

    const brokenEnv = { ...w.env, DB: { prepare() { throw new Error('boom'); } } };
    const err500 = await worker.fetch(new Request('https://id.example.com/v1/me'), brokenEnv, { waitUntil() {} });
    assert.equal(err500.status, 500);
    assertSecurityHeaders(err500, 'unexpected 500');
});

// 2 & 3. Trusted-device preservation on immediate SSO, multi-app reuse, max_age=0 conformance, and suppression
test('immediate SSO preserves __Host-vi_device even without an existing browser cookie, and multi-app trust shares one cookie', async t => {
    const w = await world(t, 'open');
    w.env.DB.db.exec("UPDATE clients SET mfa='required', mfa_trusted_device_days=30 WHERE id='app'");
    w.env.DB.db.exec("UPDATE clients SET mfa='required', mfa_trusted_device_days=7 WHERE id='other'");

    const first = await login(w, t);
    const jar1 = merge(first.flow.cookie, first.cookie);
    const req1 = new URL(first.response.headers.get('location')).searchParams.get('request_id');
    const mfa = await enrolMfa(w, jar1, csrfOf(jar1));
    assert.equal((await form(w, '/account/mfa', { csrf: csrfOf(jar1), action: 'continue', request_id: req1 }, jar1)).status, 303);

    // Clear mfa_at and verify MFA for 'app' with trust=1
    w.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');
    const chall1 = await w.authorize({}, jar1);
    assert.equal(chall1.status, 303);
    const reqApp = new URL(chall1.headers.get('location')).searchParams.get('request_id');
    const jarApp = merge(jar1, cookieJar(chall1));
    const trustApp = await form(w, '/mfa', { csrf: csrfOf(jarApp), request_id: reqApp, code: await mfa.code(1), trust: '1' }, jarApp);
    assert.equal(trustApp.status, 303);
    const deviceCookie1 = trustApp.headers.getSetCookie().find(c => c.startsWith('__Host-vi_device='));
    assert.ok(deviceCookie1);
    const deviceVal1 = deviceCookie1.split(';')[0];

    // Immediate SSO with ONLY session + device cookie (NO __Host-vi_browser cookie!) must preserve __Host-vi_device!
    w.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');
    const ssoOnlyDevice = await w.authorize({}, `${first.cookie}; ${deviceVal1}`);
    assert.equal(ssoOnlyDevice.status, 303);
    assert.ok(new URL(ssoOnlyDevice.headers.get('location')).searchParams.get('code'), 'immediate SSO skipped MFA via __Host-vi_device');

    // Negative: immediate SSO to 'other' (not yet trusted) still requires /mfa
    const challOther = await w.authorize({ client_id: 'other' }, `${first.cookie}; ${deviceVal1}`);
    assert.equal(challOther.status, 303);
    assert.match(challOther.headers.get('location'), /\/mfa\?request_id=/);

    // Now trust 'other' (7 days vs app's 30 days): cookie value must be reused and Max-Age stays >= ~30 days!
    const reqOther = new URL(challOther.headers.get('location')).searchParams.get('request_id');
    const jarOther = merge(`${first.cookie}; ${deviceVal1}`, cookieJar(challOther));
    w.env.DB.db.exec('UPDATE mfa_factors SET last_step=-1');
    const trustOther = await form(w, '/mfa', { csrf: csrfOf(jarOther), request_id: reqOther, code: await mfa.code(1), trust: '1' }, jarOther);
    assert.equal(trustOther.status, 303);
    const deviceCookie2 = trustOther.headers.getSetCookie().find(c => c.startsWith('__Host-vi_device='));
    assert.ok(deviceCookie2);
    assert.equal(deviceCookie2.split(';')[0], deviceVal1, 'existing device cookie token reused across apps');
    const maxAge = Number(/Max-Age=(\d+)/.exec(deviceCookie2)[1]);
    assert.ok(maxAge > 29 * 86400, `cookie Max-Age preserved longer trust (${maxAge})`);

    // Both apps now pass immediate SSO with the single shared cookie!
    w.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');
    const ssoApp = await w.authorize({ client_id: 'app' }, `${first.cookie}; ${deviceVal1}`);
    const ssoOther = await w.authorize({ client_id: 'other' }, `${first.cookie}; ${deviceVal1}`);
    assert.ok(new URL(ssoApp.headers.get('location')).searchParams.get('code'), 'app still trusted');
    assert.ok(new URL(ssoOther.headers.get('location')).searchParams.get('code'), 'other now trusted');

    // Negative (cookie fixation / cross-user isolation): another user sending User 1's device cookie gets a fresh token
    const user2 = await login(w, t, 'second@example.com');
    const jar2 = merge(user2.flow.cookie, user2.cookie);
    const req2 = new URL(user2.response.headers.get('location')).searchParams.get('request_id');
    const mfa2 = await enrolMfa(w, jar2, csrfOf(jar2));
    await form(w, '/account/mfa', { csrf: csrfOf(jar2), action: 'continue', request_id: req2 }, jar2);
    w.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');
    const chall2 = await w.authorize({}, `${user2.cookie}; ${deviceVal1}`);
    assert.match(chall2.headers.get('location'), /\/mfa\?request_id=/);
    const jar2mfa = merge(`${user2.cookie}; ${deviceVal1}`, cookieJar(chall2));
    const trust2 = await form(w, '/mfa', { csrf: csrfOf(jar2mfa), request_id: new URL(chall2.headers.get('location')).searchParams.get('request_id'), code: await mfa2.code(1), trust: '1' }, jar2mfa);
    assert.equal(trust2.status, 303);
    const device2Val = trust2.headers.getSetCookie().find(c => c.startsWith('__Host-vi_device=')).split(';')[0];
    assert.notEqual(device2Val, deviceVal1, 'never reuse another user or attacker-supplied device token');
});

test('max_age=0 forces re-auth even in the same second, completes multi-step MFA cleanly, and ignores trusted browsers', async t => {
    const w = await world(t, 'open');
    w.env.DB.db.exec("UPDATE clients SET mfa='required', mfa_trusted_device_days=30 WHERE id='app'");

    const first = await login(w, t);
    const jar = merge(first.flow.cookie, first.cookie);
    const req1 = new URL(first.response.headers.get('location')).searchParams.get('request_id');
    const mfa = await enrolMfa(w, jar, csrfOf(jar));
    await form(w, '/account/mfa', { csrf: csrfOf(jar), action: 'continue', request_id: req1 }, jar);

    // Trust this browser first
    w.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');
    const c1 = await w.authorize({}, jar);
    const j1 = merge(jar, cookieJar(c1));
    const trusted = await form(w, '/mfa', { csrf: csrfOf(j1), request_id: new URL(c1.headers.get('location')).searchParams.get('request_id'), code: await mfa.code(1), trust: '1' }, j1);
    const fullJar = merge(j1, cookieJar(trusted));

    // max_age=0 with prompt=none immediately after sign-in MUST return login_required
    const silent = await w.authorize({ max_age: '0', prompt: 'none' }, fullJar);
    assert.equal(silent.status, 303);
    assert.equal(new URL(silent.headers.get('location')).searchParams.get('error'), 'login_required');

    // max_age=0 interactively MUST show sign-in page (not immediate SSO) even in the same second
    const page = await w.authorize({ max_age: '0' }, fullJar);
    assert.equal(page.status, 200);
    const request_id = (await page.text()).match(/data-request-id="([^"]+)"/)[1];
    const reqJar = merge(fullJar, cookieJar(page));

    // Negative: trying to continue max_age=0 with a stale pre-request session fails with 401 login_required
    w.env.DB.db.prepare('UPDATE sessions SET auth_time=?').run(Math.floor(Date.now() / 1000) - 30);
    const staleContinue = await form(w, '/account/mfa', { csrf: csrfOf(reqJar), action: 'continue', request_id }, reqJar);
    assert.equal(staleContinue.status, 401);
    assert.equal((await staleContinue.json()).error, 'login_required');

    // Fresh sign-in for the max_age=0 request -> redirects to /mfa (NOT skipped by trusted browser!)
    turnstile(t);
    await w.post('/v1/auth/magic/request', { request_id, email: 'person@example.com', turnstile: crypto.randomUUID() }, reqJar);
    await w.drain();
    const token = w.mails.at(-1).text.match(/#token=([A-Za-z0-9_-]+)/)[1];
    const verified = await w.post('/v1/auth/magic/verify', { token }, reqJar);
    assert.equal(verified.status, 303);
    assert.match(verified.headers.get('location'), /\/mfa\?request_id=/, 'max_age=0 ignores trusted browser');
    const afterLoginJar = merge(reqJar, cookieJar(verified));

    // Even if 5 seconds pass before completing MFA (simulate by shifting auth_time back 5s while keeping it >= created - 1000)
    // Shift auth_requests.expires_at back by 5000ms and session.auth_time back by 5s so auth_time is 5s old but still >= created
    w.env.DB.db.exec('UPDATE auth_requests SET expires_at=expires_at-5000');
    w.env.DB.db.exec('UPDATE sessions SET auth_time=auth_time-5');

    // GET /mfa for max_age=0 must NOT offer the "Trust this browser" checkbox
    const mfaHtml = await (await w.call(`/mfa?request_id=${request_id}`, { headers: { cookie: afterLoginJar } })).text();
    assert.ok(!mfaHtml.includes('name="trust"'), 'max_age suppresses trust checkbox');

    // Completing /mfa (even with trust=1 posted) succeeds and issues a code (no infinite loop, no new trusted device)
    const countBefore = w.env.DB.db.prepare('SELECT count(*) n FROM trusted_devices').get().n;
    w.env.DB.db.exec('UPDATE mfa_factors SET last_step=-1');
    const finished = await form(w, '/mfa', { csrf: csrfOf(afterLoginJar), request_id, code: await mfa.code(1), trust: '1' }, afterLoginJar);
    assert.equal(finished.status, 303, await finished.clone().text());
    assert.ok(new URL(finished.headers.get('location')).searchParams.get('code'), 'max_age=0 multi-step MFA completed');
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM trusted_devices').get().n, countBefore);
    assert.ok(!finished.headers.getSetCookie().some(c => c.startsWith('__Host-vi_device=')));
});

test('mfaGate never bypasses enrolment via trusted_devices, and mfa-challenge honours acrRequested, max_age, and agent_consent_mfa', async t => {
    const w = await world(t, 'open');
    w.env.DB.db.exec("UPDATE clients SET mfa='required', mfa_trusted_device_days=30 WHERE id='app'");

    // User has NO confirmed factors, yet a leftover trusted_devices row exists in DB
    const first = await login(w, t);
    const jar = merge(first.flow.cookie, first.cookie);
    const userId = w.env.DB.db.prepare('SELECT id FROM users').get().id;
    const devToken = 'T'.repeat(43);
    const now = Date.now();
    w.env.DB.db.prepare('INSERT INTO trusted_devices(hash,user_id,client_id,name,created,last_used,expires_at) VALUES(?,?,?,?,?,?,?)')
        .run(await sha256(devToken), userId, 'app', 'Stale', now, now, now + 86400000);
    const enrolResp = await w.authorize({}, `${jar}; __Host-vi_device=${devToken}`);
    assert.equal(enrolResp.status, 303);
    assert.match(enrolResp.headers.get('location'), /\/account\/mfa\?request_id=/, 'trusted device never bypasses enrolment');

    // Now enrol a factor and check /mfa trust checkbox under acr_values variations and max_age
    const mfa = await enrolMfa(w, jar, csrfOf(jar));
    w.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');

    // max_age=300 must ignore trusted device and hide trust checkbox
    const maxAgeResp = await w.authorize({ max_age: '300' }, `${jar}; __Host-vi_device=${devToken}`);
    assert.equal(maxAgeResp.status, 303);
    assert.match(maxAgeResp.headers.get('location'), /\/mfa\?request_id=/, 'max_age ignores trusted device');
    const maxAgeId = new URL(maxAgeResp.headers.get('location')).searchParams.get('request_id');
    const maxAgeJar = merge(jar, cookieJar(maxAgeResp));
    const maxAgeHtml = await (await w.call(`/mfa?request_id=${maxAgeId}`, { headers: { cookie: maxAgeJar } })).text();
    assert.ok(!maxAgeHtml.includes('name="trust"'));

    // acr_values listing BOTH mfa and sf does NOT demand MFA (acrRequested is false), so trust checkbox IS shown
    const dualAcr = await w.authorize({ acr_values: 'urn:imprim:acr:mfa urn:imprim:acr:sf' }, jar);
    assert.equal(dualAcr.status, 303);
    const dualId = new URL(dualAcr.headers.get('location')).searchParams.get('request_id');
    const dualJar = merge(jar, cookieJar(dualAcr));
    const dualHtml = await (await w.call(`/mfa?request_id=${dualId}`, { headers: { cookie: dualJar } })).text();
    assert.ok(dualHtml.includes('name="trust"'), 'acr_values allowing sf still offers browser trust');

    // Agent consent with agent_consent_mfa='required' suppresses trust checkbox and ignores trust=1
    const aw = await agentWorld(t);
    aw.env.DB.db.exec("UPDATE clients SET mfa='optional', mfa_trusted_device_days=30, agent_consent_mfa='required' WHERE id='app'");
    const agentFlow = await aw.start();
    const agentMfa = await enrolMfa(aw, agentFlow.cookie, csrfOf(agentFlow.cookie));
    aw.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');
    const agentChallenge = await aw.call(`/mfa?request_id=${agentFlow.id}`, { headers: { cookie: agentFlow.cookie } });
    assert.equal(agentChallenge.status, 200);
    assert.ok(!(await agentChallenge.text()).includes('name="trust"'), 'agent_consent_mfa=required hides trust checkbox');
    const agentPost = await form(aw, '/mfa', { csrf: csrfOf(agentFlow.cookie), request_id: agentFlow.id, code: await agentMfa.code(1), trust: '1' }, agentFlow.cookie);
    assert.equal(agentPost.status, 303);
    assert.equal(aw.env.DB.db.prepare('SELECT count(*) n FROM trusted_devices').get().n, 0);
});

// 4. Passkey registration atomic freshness & factor re-check + cross-session MFA challenge
test('addPasskey re-checks freshness and confirmed factors, guards atomically in D1 batch, and MFA claimChallenge does not consume another user challenge', async t => {
    const w = await world(t);
    const first = await login(w, t);
    const jar = merge(first.flow.cookie, first.cookie);
    const api = (path, body, c) => w.post(path, { csrf: csrfOf(c), ...body }, c);
    const device = await authenticator();

    // Case A: auth_time goes stale AFTER beginPasskey -> addPasskey refuses with 403 reauth_required
    const opt1 = await (await api('/account/passkeys/options', {}, jar)).json();
    const att1 = await device.create(opt1.publicKey);
    w.env.DB.db.prepare('UPDATE sessions SET auth_time=?').run(Math.floor(Date.now() / 1000) - 3600);
    const staleReg = await api('/account/passkeys/register', att1, jar);
    assert.equal(staleReg.status, 403);
    assert.equal((await staleReg.json()).error, 'reauth_required');
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM webauthn_credentials').get().n, 0);

    // Case B: a confirmed factor is added AFTER beginPasskey while session has no fresh MFA -> addPasskey refuses with 403 mfa_required
    w.env.DB.db.prepare('UPDATE sessions SET auth_time=?, mfa_at=NULL').run(Math.floor(Date.now() / 1000));
    const opt2 = await (await api('/account/passkeys/options', {}, jar)).json();
    const att2 = await device.create(opt2.publicKey);
    const userId = w.env.DB.db.prepare('SELECT id FROM users').get().id;
    w.env.DB.db.prepare("INSERT INTO mfa_factors(id,user_id,type,name,sealed_secret,confirmed,created) VALUES('f1',?,'totp','App','s',1,?)").run(userId, Date.now());
    const mfaReqReg = await api('/account/passkeys/register', att2, jar);
    assert.equal(mfaReqReg.status, 403);
    assert.equal((await mfaReqReg.json()).error, 'mfa_required');
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM webauthn_credentials').get().n, 0);

    // Case C: atomic admin_assertions guard catches concurrent revocation/factor change inside the D1 batch
    w.env.DB.db.exec('DELETE FROM mfa_factors');
    const opt3 = await (await api('/account/passkeys/options', {}, jar)).json();
    const att3 = await device.create(opt3.publicKey);
    const sessHash = await sha256(cookieValue(jar, 'session'));
    const liveSess = await sessionByHash(w.env, sessHash);
    // Simulate session being deleted concurrently right after the handler loaded it, before addPasskey batch commits
    w.env.DB.db.prepare('DELETE FROM sessions WHERE hash=?').run(sessHash);
    await assert.rejects(
        () => addPasskey(new Request(w.env.ISSUER + '/account/passkeys/register', { headers: { cookie: jar } }), w.env, null, liveSess, att3),
        err => err.status === 409 && err.code === 'conflict'
    );
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM webauthn_credentials').get().n, 0);
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM recovery_codes').get().n, 0);

    // Case D: cross-session passkey MFA challenge in the same browser is NOT consumed by another user
    const uA = await login(w, t, 'a@example.com');
    const jarA = merge(uA.flow.cookie, uA.cookie);
    const devA = await authenticator();
    const regA = await (await api('/account/passkeys/options', {}, jarA)).json();
    assert.equal((await api('/account/passkeys/register', await devA.create(regA.publicKey), jarA)).status, 200);
    w.env.DB.db.exec('UPDATE sessions SET mfa_at=NULL');

    // User A creates an MFA challenge bound to uA.flow.cookie
    const mfaOptA = await (await api('/v1/auth/passkey/options', { purpose: 'mfa' }, jarA)).json();
    const assertionA = await devA.get(mfaOptA.publicKey);

    // User B signs in and sends User A's challenge from the SAME browser cookie (uA.flow.cookie)
    const uB = await login(w, t, 'b@example.com');
    const jarB = merge(uA.flow.cookie, uB.cookie);
    const steal = await api('/v1/auth/passkey/verify', { purpose: 'mfa', ...assertionA }, jarB);
    assert.equal(steal.status, 403);
    assert.equal((await steal.json()).error, 'access_denied');

    // User A's challenge is STILL intact and succeeds for User A!
    const okA = await api('/v1/auth/passkey/verify', { purpose: 'mfa', ...assertionA }, jarA);
    assert.equal(okA.status, 200, await okA.clone().text());
});

// 5. Snapshot authorization-time claims on codes for session continuation
test('codes snapshot authorization-time claims across session continuation and survive mid-flight session_hash rotation via sid', async t => {
    const w = await world(t, 'open'), db = w.env.DB.db;
    db.exec(`UPDATE clients SET sign_in_methods='["email"]' WHERE id='app'`);
    db.exec(`UPDATE clients SET sign_in_methods='["passkey"]' WHERE id='other'`);

    // 1. User signs in to 'app' via single-factor email -> gets code1 (not exchanged yet!)
    const first = await login(w, t);
    const jar = merge(first.flow.cookie, first.cookie);
    const code1 = first.code;
    const origSession = db.prepare('SELECT * FROM sessions').get();
    // Backdate origSession & code1 auth_time slightly so T1 < T2 is unmistakable
    const t1 = origSession.auth_time - 120;
    db.prepare('UPDATE sessions SET auth_time=? WHERE hash=?').run(t1, origSession.hash);
    db.prepare('UPDATE codes SET auth_time=?').run(t1);

    // 2. Register passkey (needs fresh auth_time temporarily, then restore or sign in)
    db.prepare('UPDATE sessions SET auth_time=? WHERE hash=?').run(Math.floor(Date.now() / 1000), origSession.hash);
    const device = await authenticator();
    const regOpt = await (await w.post('/account/passkeys/options', { csrf: csrfOf(jar) }, jar)).json();
    assert.equal((await w.post('/account/passkeys/register', { csrf: csrfOf(jar), ...await device.create(regOpt.publicKey) }, jar)).status, 200);

    // 3. Reauthenticate to 'other' via passkey -> continueSession rotates session_hash and keeps sid, setting mfa_at & passkey method
    const flow2 = await begin(w, jar, { client_id: 'other', prompt: 'login' });
    const jar2 = merge(jar, flow2.cookie);
    const pOpt = await (await w.post('/v1/auth/passkey/options', { request_id: flow2.request_id }, jar2)).json();
    const pVer = await w.post('/v1/auth/passkey/verify', await device.get(pOpt.publicKey), jar2);
    assert.equal(pVer.status, 200, await pVer.clone().text());
    const liveSession = db.prepare('SELECT * FROM sessions').get();
    assert.equal(liveSession.sid, origSession.sid, 'sid preserved by continuation');
    assert.notEqual(liveSession.hash, origSession.hash, 'session hash rotated');
    assert.equal(liveSession.method, 'passkey');
    assert.ok(liveSession.mfa_at != null);

    // 4. Now exchange code1 at 'app' (which ONLY allows 'email'):
    // MUST succeed and emit code1's original single-factor email claims (NOT passkey / MFA!)
    const ex1 = await w.exchange(code1);
    assert.equal(ex1.status, 200, await ex1.clone().text());
    const tok1 = await ex1.json();
    const c1 = jwtClaims(tok1.id_token);
    assert.equal(c1.auth_time, t1, 'snapshotted auth_time preserved');
    assert.deepEqual(c1.amr, ['email'], 'snapshotted amr preserved');
    assert.equal(c1.acr, 'urn:imprim:acr:sf', 'single-factor code must NOT inherit later session mfa_at');
    assert.equal(c1.sid, liveSession.sid, 'sid matches continued session');

    // 5. Simulate mid-flight session_hash rotation: code has sid matching live session, even if its session_hash is stale
    const code2 = codeAt((await pVer.json()).redirect);
    db.exec('PRAGMA foreign_keys=OFF');
    db.prepare("UPDATE codes SET session_hash='stale_hash_rotated_mid_flight', sid=?").run(liveSession.sid);
    db.exec('PRAGMA foreign_keys=ON');
    const ex2 = await w.exchange(code2, {}, basic('other'));
    assert.equal(ex2.status, 200, await ex2.clone().text());
    assert.equal(jwtClaims((await ex2.json()).id_token).sid, liveSession.sid);

    // Negative: revoked session (neither hash nor sid exists) fails exchange
    const flow3 = await begin(w, merge(jar2, cookieJar(pVer)), { client_id: 'other', prompt: 'login' });
    const jar3 = merge(jar2, cookieJar(pVer), flow3.cookie);
    const pOpt3 = await (await w.post('/v1/auth/passkey/options', { request_id: flow3.request_id }, jar3)).json();
    const pVer3 = await w.post('/v1/auth/passkey/verify', await device.get(pOpt3.publicKey), jar3);
    const code3 = codeAt((await pVer3.json()).redirect);
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('DELETE FROM sessions');
    db.exec('PRAGMA foreign_keys=ON');
    assert.equal((await w.exchange(code3, {}, basic('other'))).status, 400);
});

// 6. Password lockout on change, order of checks on /account/password, degraded Turnstile audit
test('password change enforces failure lockout; /account/password checks method and account before saving; degraded Turnstile is audited', async t => {
    const w = await world(t, 'open'), db = w.env.DB.db;
    db.exec(`UPDATE clients SET sign_in_methods='["email","password"]' WHERE id='app'`);
    let turnstileMode = 'ok';
    const mockNet = () => t.mock.method(globalThis, 'fetch', async url => {
        url = String(url);
        if (url.includes('challenges.cloudflare.com')) {
            if (turnstileMode === 'down') throw new TypeError('down');
            return Response.json({ success: true, action: 'sign_in', hostname: 'id.example.com' });
        }
        if (url.startsWith('https://api.pwnedpasswords.com/range/')) return new Response('ABC:1');
        throw new Error('Unexpected fetch: ' + url);
    });

    // Set initial password via fresh email link
    const first = await login(w, t);
    mockNet();
    const jar = merge(first.flow.cookie, first.cookie);
    const setRes = await form(w, '/account/password', { csrf: csrfOf(jar), password: GOOD_PW }, jar);
    assert.equal(setRes.status, 303);

    // Switch session to password method so current_password is required on change
    db.exec("UPDATE sessions SET method='password'");
    // 10 wrong current_password attempts lock out the account
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i++) {
        const bad = await form(w, '/account/password', { csrf: csrfOf(jar), current_password: 'wrong password', password: 'a brand new passphrase' }, jar);
        assert.equal(bad.status, 403, `attempt ${i + 1}`);
    }
    // 11th attempt even with CORRECT current_password is refused with 429 rate_limit
    const locked = await form(w, '/account/password', { csrf: csrfOf(jar), current_password: GOOD_PW, password: 'a brand new passphrase' }, jar);
    assert.equal(locked.status, 429);
    assert.equal((await locked.json()).error, 'rate_limit');

    // Clear lockout and verify successful change clears failures
    db.exec('DELETE FROM rate_limits');
    for (let i = 0; i < 3; i++) await form(w, '/account/password', { csrf: csrfOf(jar), current_password: 'wrong', password: 'a brand new passphrase' }, jar);
    const okChange = await form(w, '/account/password', { csrf: csrfOf(jar), current_password: GOOD_PW, password: 'a brand new passphrase' }, jar);
    assert.equal(okChange.status, 303);
    assert.equal(db.prepare("SELECT count(*) n FROM rate_limits WHERE key LIKE 'pw-fail:%'").get().n, 0);

    // Order of checks on /account/password: app without password method refuses GET and POST BEFORE saving password!
    db.exec(`UPDATE clients SET sign_in_methods='["email"]' WHERE id='other'`);
    const otherFlow = await begin(w, jar, { client_id: 'other', prompt: 'login' });
    const otherJar = merge(jar, otherFlow.cookie);
    const oldHash = db.prepare('SELECT hash FROM user_passwords').get().hash;
    assert.equal((await w.call(`/account/password?request_id=${otherFlow.request_id}`, { headers: { cookie: otherJar } })).status, 403);
    const postNoPw = await form(w, '/account/password', {
        csrf: csrfOf(otherJar), request_id: otherFlow.request_id, current_password: 'a brand new passphrase', password: 'should never be saved'
    }, otherJar);
    assert.equal(postNoPw.status, 403);
    assert.equal(db.prepare('SELECT hash FROM user_passwords').get().hash, oldHash, 'password not mutated when method disallowed');

    // Order of checks on /account/password: id_token_hint for another account refuses GET and POST BEFORE saving!
    const tokensA = await (await w.exchange(first.code)).json();
    const userB = await login(w, t, 'other@example.com');
    mockNet();
    const jarB = merge(userB.flow.cookie, userB.cookie);
    const hintedFlow = await begin(w, jarB, { id_token_hint: tokensA.id_token });
    const hintedJar = merge(jarB, hintedFlow.cookie);
    assert.equal((await w.call(`/account/password?request_id=${hintedFlow.request_id}`, { headers: { cookie: hintedJar } })).status, 401);
    const postHinted = await form(w, '/account/password', {
        csrf: csrfOf(hintedJar), request_id: hintedFlow.request_id, password: 'should never be saved'
    }, hintedJar);
    assert.equal(postHinted.status, 401);
    assert.equal(db.prepare("SELECT count(*) n FROM user_passwords WHERE user_id=(SELECT id FROM users WHERE email='other@example.com')").get().n, 0);

    // Degraded Turnstile on POST /v1/auth/password writes turnstile_degraded audit event with action='password'
    turnstileMode = 'down';
    const degFlow = await begin(w);
    const degRes = await w.post('/v1/auth/password', {
        request_id: degFlow.request_id, email: 'person@example.com', password: 'a brand new passphrase', turnstile: 'tok'
    }, degFlow.cookie);
    assert.equal(degRes.status, 200, await degRes.clone().text());
    const degAudit = db.prepare("SELECT detail FROM audit WHERE event='turnstile_degraded'").all();
    assert.equal(degAudit.length, 1);
    assert.deepEqual(JSON.parse(degAudit[0].detail), { action: 'password' });
});

// 7. Generic OIDC registry provider SSRF/URL & JWKS & iat hardening
test('OIDC provider config rejects SSRF/credential/non-443/query issuers and upstream validates endpoints, JWKS key use/alg/key_ops, and integer iat', async t => {
    // validateRealmConfig issuer rejections
    for (const issuer of [
        'http://sso.example', 'https://user:pass@sso.example', 'https://@sso.example',
        'https://sso.example:8443', 'https://sso.example?a=1', 'https://sso.example#frag',
        'https://127.0.0.1', 'https://10.0.0.1', 'https://172.16.0.1', 'https://192.168.1.1',
        'https://169.254.169.254', 'https://0.0.0.0', 'https://[::1]', 'https://[::ffff:127.0.0.1]',
        'https://[fe80::1]', 'https://[fc00::1]', 'https://localhost', 'https://idp.internal', 'https://127.1',
        'https://sso.acme.test', 'https://metadata.google.internal'
    ]) {
        assert.throws(
            () => validateRealmConfig({ providers: { acme: { type: 'oidc', issuer, client_id: 'c', client_secret: { env: 'S' } } } }),
            err => err.code === 'realm_config',
            `must reject issuer: ${issuer}`
        );
    }
    // Valid issuers pass
    assert.ok(validateRealmConfig({ providers: { acme: { type: 'oidc', issuer: 'https://sso.example', client_id: 'c', client_secret: { env: 'S' } } } }));

    // Discovery returning forbidden endpoint URLs is rejected with 502 without fetching the forbidden URL
    for (const [label, patch] of [
        ['private token_endpoint', { token_endpoint: 'https://169.254.169.254/token' }],
        ['non-443 jwks_uri', { jwks_uri: 'https://sso.acme.example:8443/keys' }],
        ['credentialed token_endpoint', { token_endpoint: 'https://a:b@sso.acme.example/token' }],
        ['loopback authorization_endpoint', { authorization_endpoint: 'https://[::1]/authorize' }]
    ]) {
        const w = await world(t); w.env.ACME_SECRET = 'shh';
        w.env.DB.db.prepare("UPDATE realms SET config=json_set(config,'$.providers.acme',json(?)) WHERE id='default'")
            .run(JSON.stringify({ type: 'oidc', issuer: 'https://sso.acme.example', client_id: 'c1', client_secret: { env: 'ACME_SECRET' } }));
        w.env.DB.db.prepare("UPDATE clients SET sign_in_methods='[\"acme\"]' WHERE id='app'").run();
        forgetRealms(w.env);
        t.mock.method(globalThis, 'fetch', async url => {
            if (String(url) === 'https://sso.acme.example/.well-known/openid-configuration') {
                return Response.json({
                    issuer: 'https://sso.acme.example',
                    authorization_endpoint: 'https://sso.acme.example/authorize',
                    token_endpoint: 'https://sso.acme.example/token',
                    jwks_uri: 'https://sso.acme.example/keys',
                    ...patch
                });
            }
            throw new Error('Must not fetch forbidden URL: ' + url);
        });
        const flow = await begin(w);
        const start = await w.call(`/v1/auth/provider/acme/start?request_id=${flow.request_id}`, { headers: { cookie: flow.cookie } });
        assert.equal(start.status, 502, label);
    }

    // JWKS key metadata (use, alg, key_ops) and non-integer iat enforcement
    const rsa = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const baseJwk = { ...await crypto.subtle.exportKey('jwk', rsa.publicKey), kid: 'k1' };

    for (const [label, jwkPatch, claimsPatch] of [
        ['use=enc', { use: 'enc' }, {}],
        ['mismatched alg', { use: 'sig', alg: 'PS256' }, {}],
        ['key_ops without verify', { use: 'sig', key_ops: ['encrypt'] }, {}],
        ['string iat', { use: 'sig', alg: 'RS256' }, { iat: 'not-a-number' }],
        ['float iat', { use: 'sig', alg: 'RS256' }, { iat: 12345.67 }],
        ['null iat', { use: 'sig', alg: 'RS256' }, { iat: null }]
    ]) {
        const w = await world(t); w.env.ACME_SECRET = 'shh';
        w.env.DB.db.prepare("UPDATE realms SET config=json_set(config,'$.providers.acme',json(?)) WHERE id='default'")
            .run(JSON.stringify({ type: 'oidc', issuer: 'https://sso.acme.example', client_id: 'c1', client_secret: { env: 'ACME_SECRET' } }));
        w.env.DB.db.prepare("UPDATE clients SET sign_in_methods='[\"acme\"]' WHERE id='app'").run();
        forgetRealms(w.env);
        let nonce;
        t.mock.method(globalThis, 'fetch', async url => {
            url = String(url);
            if (url === 'https://sso.acme.example/.well-known/openid-configuration')
                return Response.json({ issuer: 'https://sso.acme.example', authorization_endpoint: 'https://sso.acme.example/authorize', token_endpoint: 'https://sso.acme.example/token', jwks_uri: 'https://sso.acme.example/keys' });
            if (url === 'https://sso.acme.example/keys')
                return Response.json({ keys: [{ ...baseJwk, ...jwkPatch }] });
            if (url === 'https://sso.acme.example/token') {
                const now = Math.floor(Date.now() / 1000);
                const payload = { iss: 'https://sso.acme.example', aud: 'c1', sub: 'u1', email: 'person@example.com', email_verified: true, nonce, iat: now, exp: now + 300, ...claimsPatch };
                const input = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(payload)}`;
                const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, new TextEncoder().encode(input))).toString('base64url');
                return Response.json({ id_token: `${input}.${sig}`, access_token: 'x', token_type: 'Bearer' });
            }
            throw new Error('Unexpected fetch: ' + url);
        });
        const flow = await begin(w);
        const start = await w.call(`/v1/auth/provider/acme/start?request_id=${flow.request_id}`, { headers: { cookie: flow.cookie } });
        const authUrl = new URL(start.headers.get('location'));
        nonce = authUrl.searchParams.get('nonce');
        const jar = [flow.cookie, cookieJar(start)].join('; ');
        const cb = await w.call(`/login/provider/acme/callback?code=ok&state=${authUrl.searchParams.get('state')}`, { headers: { cookie: jar } });
        assert.equal(cb.status, 401, `${label} must be refused with 401`);
    }
});

// 8. New-device alert recipient locale
test('new-device security notice uses the recipient saved locale rather than the sign-in request language', async t => {
    const w = await world(t, 'open');
    turnstile(t);
    const signInFrom = async (ua, acceptLanguage, uiLocales = 'es') => {
        const flow = await begin(w, '', { ui_locales: uiLocales });
        await w.post('/v1/auth/magic/request', { request_id: flow.request_id, email: 'person@example.com', turnstile: crypto.randomUUID() }, flow.cookie);
        await w.drain();
        const token = w.mails.at(-1).text.match(/#token=([A-Za-z0-9_-]+)/)[1];
        const res = await w.call('/v1/auth/magic/verify', {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: w.env.ISSUER, cookie: flow.cookie, 'user-agent': ua, 'accept-language': acceptLanguage },
            body: JSON.stringify({ token })
        });
        assert.equal(res.status, 303);
        await w.drain();
    };
    // First sign-in from Device 1 (no notice on first device)
    await signInFrom('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0', 'en');
    // User saves German as their account locale
    w.env.DB.db.exec("UPDATE users SET locale='de'");
    const beforeMails = w.mails.length;
    // Second sign-in from Device 2 with attacker's French Accept-Language and Spanish ui_locales
    await signInFrom('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0', 'fr', 'es');
    const notice = w.mails.slice(beforeMails).find(m => !m.text.includes('#token='));
    assert.ok(notice, 'new-device notice email was sent');
    // Must be in German (recipientLocale), NOT English, French, or Spanish
    assert.match(notice.subject, /neue Anmeldung/i, `expected German subject, got: ${notice.subject}`);
});

// 9a. github-profile.mjs bounded read, body cancel, and 502 mapping
test('githubProfile bounds response size, cancels non-2xx bodies, and maps transport/parse errors to 502 github_unavailable', async t => {
    const env = { ISSUER: 'https://id.example.com', GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'sec' };

    // Non-2xx cancels body and returns 502
    let cancelled = false;
    t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
        cancel() { cancelled = true; }
    }), { status: 503 }));
    await assert.rejects(() => githubProfile(env, 'code', 'v'.repeat(43)), err => err.status === 502 && err.code === 'github_unavailable');
    assert.equal(cancelled, true, 'non-2xx response body cancelled');

    // Oversized (> 64 KiB) cancels stream and returns 502
    let oversizedCancelled = false;
    t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(40000)); },
        cancel() { oversizedCancelled = true; }
    }), { status: 200 }));
    await assert.rejects(() => githubProfile(env, 'code', 'v'.repeat(43)), err => err.status === 502 && err.code === 'github_unavailable');
    assert.equal(oversizedCancelled, true, 'oversized stream cancelled');

    // Network/timeout rejection returns 502
    t.mock.method(globalThis, 'fetch', async () => { throw new DOMException('timeout', 'TimeoutError'); });
    await assert.rejects(() => githubProfile(env, 'code', 'v'.repeat(43)), err => err.status === 502 && err.code === 'github_unavailable');

    // Malformed JSON returns 502
    t.mock.method(globalThis, 'fetch', async () => new Response('{not json', { status: 200 }));
    await assert.rejects(() => githubProfile(env, 'code', 'v'.repeat(43)), err => err.status === 502 && err.code === 'github_unavailable');
});

// 9b. logout-hint.mjs uses cachedJwks
test('ownIdToken uses cachedJwks instead of querying signing_keys on every verification, and respects key revocation', async t => {
    const w = await world(t);
    const first = await login(w, t);
    const { id_token } = await (await w.exchange(first.code)).json();

    // Prime cache
    const claims1 = await ownIdToken(w.env, id_token);
    assert.ok(claims1.sub);

    // Second verification must hit the cachedJwks memo, not signing_keys in D1
    let signingKeyQueries = 0;
    const origPrepare = w.env.DB.prepare;
    w.env.DB.prepare = (sql, ...rest) => {
        if (sql.includes('signing_keys')) signingKeyQueries++;
        return origPrepare.call(w.env.DB, sql, ...rest);
    };
    try {
        const claims2 = await ownIdToken(w.env, id_token);
        assert.equal(claims2.sub, claims1.sub);
        assert.equal(signingKeyQueries, 0, 'ownIdToken served from cachedJwks');
    } finally {
        w.env.DB.prepare = origPrepare;
    }

    // Revoking the key invalidates cachedJwks so ownIdToken immediately refuses the old token
    const admin = await adminLogin(w);
    const header = JSON.parse(Buffer.from(id_token.split('.')[0], 'base64url'));
    assert.equal((await admin.post(`keys/${header.kid}/revoke`)).status, 200);
    await assert.rejects(() => ownIdToken(w.env, id_token), err => err.status === 400 && err.code === 'invalid_request');
});

// 9c. pages/sign-in.mjs hides invite-only copy when allowed_domains is configured
test('sign-in page omits invite-only notice when invited app configures allowed_domains', async t => {
    const w = await world(t, 'invited');
    // Pure invited app: shows invite-only note on /authorize and /login?request_id=...
    const pureFlow = await begin(w);
    const pureAuthHtml = await (await w.authorize()).text();
    const pureLoginHtml = await (await w.call(`/login?request_id=${pureFlow.request_id}`, { headers: { cookie: pureFlow.cookie } })).text();
    assert.match(pureAuthHtml, /Use the address you were invited with/);
    assert.match(pureLoginHtml, /Use the address you were invited with/);

    // Invited app with allowed_domains: omits invite-only note on both /authorize and /login?request_id=...
    w.env.DB.db.exec(`UPDATE clients SET allowed_domains='["acme.example"]' WHERE id='app'`);
    const domFlow = await begin(w);
    const domAuthHtml = await (await w.authorize()).text();
    const domLoginHtml = await (await w.call(`/login?request_id=${domFlow.request_id}`, { headers: { cookie: domFlow.cookie } })).text();
    assert.doesNotMatch(domAuthHtml, /Use the address you were invited with/);
    assert.doesNotMatch(domLoginHtml, /Use the address you were invited with/);
});
