import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyActor } from '../apps/server/src/workspaces/actor.mjs';
import { basic, begin, cookieJar, login, world } from './support/world.mjs';
import { agentWorld } from './support/agents.mjs';
import { adminLogin, enrolMfa } from './support/admin.mjs';
import { api, appToken, beforeSessionInsert, claims, codeAt, cookieValue, exchange, form, get, magicToken, merge,
    passwordSetup, registerPasskey, sessionFor, signInWithGithub } from './support/reauthentication.mjs';
import { hashPassword } from '../apps/server/src/auth/password-hash.mjs';
import { issueSession } from '../apps/server/src/auth/session.mjs';
import { createClient } from '../packages/imprim-client/index.mjs';
import { deliverLogout } from '../apps/server/src/oidc/backchannel.mjs';
import { forgetRealms, realmEnv } from '../apps/server/src/realms/realm.mjs';

// Signs in to a second app in the browser that holds `jar`, proving the address again.
async function again(w, jar, changes, email = 'person@example.com') {
    const flow = await begin(w, jar, { client_id: 'other', ...changes }), browser = merge(jar, flow.cookie);
    await w.post('/v1/auth/magic/request', { request_id: flow.request_id, email, turnstile: crypto.randomUUID() }, browser);
    await w.drain();
    const token = w.mails.at(-1).text.match(/#token=([A-Za-z0-9_-]+)/)[1];
    const response = await w.post('/v1/auth/magic/verify', { token }, browser);
    assert.equal(response.status, 303, await response.clone().text());
    return { jar: merge(browser, cookieJar(response)), code: new URL(response.headers.get('location')).searchParams.get('code') };
}

async function twoApps(t) {
    const w = await world(t), db = w.env.DB.db;
    db.exec("UPDATE clients SET backchannel_uri='https://'||id||'.example/logout'");
    const first = await login(w, t), jar = merge(first.flow.cookie, first.cookie);
    const tokens = await (await w.exchange(first.code)).json();
    return { w, db, jar, tokens };
}
const outbox = db => db.prepare('SELECT client_id FROM logout_outbox ORDER BY client_id').all().map(row => row.client_id);
const signOut = (w, jar) => w.call('/logout', { method: 'POST', headers: { origin: w.env.ISSUER, cookie: jar, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: jar.match(/__Host-vi_csrf=([^;]+)/)[1] }) });

for (const [name, changes] of [['prompt=login', { prompt: 'login' }], ['a lapsed max_age', { max_age: '300' }]])
    test(`sign-out reaches every app after ${name} signed the same person in again in the same browser`, async t => {
        const { w, db, jar } = await twoApps(t);
        if (changes.max_age) db.exec('UPDATE sessions SET auth_time=auth_time-3600');
        const second = await again(w, jar, changes);
        assert.equal((await w.exchange(second.code, {}, basic('other'))).status, 200);
        assert.equal((await signOut(w, second.jar)).status, 303);
        assert.deepEqual(outbox(db), ['app', 'other']);
        assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM app_sessions').get().n, 0);
    });

const password = 'correct horse battery staple';
const signInToOther = (w, jar, changes = {}) => begin(w, jar, { client_id: 'other', prompt: 'login', ...changes });
const verifyLink = (w, token, jar, fields) => w.post('/v1/auth/magic/verify', { token, ...fields }, jar);
const sessionApps = (db, sid) => db.prepare('SELECT * FROM app_sessions WHERE sid=? ORDER BY client_id').all(sid);
async function freshLink(w, jar, fields) {
    const flow = await signInToOther(w, jar), browser = merge(jar, flow.cookie);
    return { browser, token: await magicToken(w, browser, { request_id: flow.request_id, ...fields }) };
}

for (const method of ['password', 'passkey', 'github', 'set password']) {
    test(`reauthentication by ${method} keeps the app logout sid and issues fresh credentials`, async t => {
        const { w, db, jar, tokens } = await twoApps(t);
        const first = claims(tokens.id_token);
        const offered = method === 'set password' ? 'password' : method;
        db.prepare("UPDATE clients SET sign_in_methods=? WHERE id='other'").run(JSON.stringify([offered]));
        // Leave out prompt and max_age. The first session's email method is enough to require a fresh sign-in.
        const flow = await signInToOther(w, jar, { prompt: null }), browser = merge(jar, flow.cookie);
        const device = method === 'passkey' ? await registerPasskey(w, browser) : null;
        db.exec("UPDATE sessions SET auth_time=auth_time-3600, expires_at=expires_at-3600000, google_hd='old.example', mfa_at=1, amr='[\"old\"]'");
        const previous = await sessionFor(db, browser);
        let response, redirect;
        if (method === 'password') {
            const stored = await hashPassword(password);
            db.prepare('INSERT INTO user_passwords VALUES(?,?,?,?,?,0,0)').run(first.sub, stored.algorithm, stored.iterations, stored.salt, stored.hash);
            response = await w.post('/v1/auth/password', { email: 'person@example.com', password, request_id: flow.request_id, turnstile: crypto.randomUUID() }, browser);
        } else if (method === 'passkey') {
            const options = await (await w.post('/v1/auth/passkey/options', { request_id: flow.request_id }, browser)).json();
            response = await w.post('/v1/auth/passkey/verify', await device.get(options.publicKey), browser);
        } else if (method === 'github') {
            response = await signInWithGithub(t, w, flow, browser);
        } else {
            const setup = await passwordSetup(t, w, flow, browser);
            assert.equal((await sessionFor(db, setup)).sid, first.sid);
            assert.equal(await sessionFor(db, browser), undefined);
            response = await form(w, '/account/password', { csrf: cookieValue(setup, 'csrf'), request_id: flow.request_id, password }, setup);
            assert.equal(await sessionFor(db, setup), undefined);
        }
        if (method === 'password' || method === 'passkey') {
            assert.equal(response.status, 200, await response.clone().text());
            ({ redirect } = await response.json());
        } else {
            assert.equal(response.status, 303, await response.clone().text());
            redirect = response.headers.get('location');
        }
        const current = merge(browser, cookieJar(response));
        const second = claims((await exchange(w, codeAt(redirect), 'other')).id_token);
        const session = await sessionFor(db, current);
        assert.equal(second.sid, first.sid);
        assert.equal(second.auth_time, session.auth_time);
        assert.ok(second.auth_time > previous.auth_time);
        assert.ok(session.expires_at > previous.expires_at);
        assert.equal(session.method, offered);
        assert.equal(session.google_hd, null);
        assert.equal(session.admin_until, null);
        assert.deepEqual(second.amr, { password: ['pwd'], passkey: ['swk', 'user', 'mfa'], github: ['github'] }[offered]);
        if (method === 'passkey') assert.ok(session.mfa_at > previous.mfa_at);
        else assert.equal(session.mfa_at, null);
        assert.notEqual(cookieValue(current, 'session'), cookieValue(jar, 'session'));
        assert.notEqual(cookieValue(current, 'csrf'), cookieValue(jar, 'csrf'));
        assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1);
        assert.equal((await signOut(w, current)).status, 303);
        assert.deepEqual(outbox(db), ['app', 'other']);
    });
}

test('three fresh app sign-ins in one browser keep their ID token and signed logout token sids', async t => {
    const { w, db, jar, tokens } = await twoApps(t);
    db.exec(`INSERT INTO clients(id,secret_hash,redirect_uris,signup_policy,sign_in_methods,backchannel_uri)
        SELECT 'third',secret_hash,redirect_uris,signup_policy,sign_in_methods,'https://third.example/logout' FROM clients WHERE id='app'`);
    const second = await again(w, jar, { prompt: 'login' });
    const third = await again(w, second.jar, { client_id: 'third', prompt: 'login' });
    const ids = { app: tokens.id_token, other: (await exchange(w, second.code, 'other')).id_token,
        third: (await exchange(w, third.code, 'third')).id_token };
    const hint = new URLSearchParams({ id_token_hint: ids.app });
    assert.equal((await get(w, '/logout?' + hint, third.jar)).status, 200);
    assert.equal((await form(w, '/logout', { ...Object.fromEntries(hint), csrf: cookieValue(third.jar, 'csrf') }, third.jar)).status, 303);
    const events = db.prepare('SELECT * FROM logout_outbox ORDER BY client_id').all();
    assert.deepEqual(events.map(row => row.client_id), Object.keys(ids));
    const verified = new Map();
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const clientId = new URL(url).hostname.split('.')[0];
        const client = createClient({ issuer: w.env.ISSUER, clientId, redirectUri: 'https://app.example/callback',
            fetch: jwks => w.call(new URL(jwks).pathname) });
        verified.set(clientId, await client.verifyLogoutToken(new URLSearchParams(init.body).get('logout_token')));
        return new Response(null, { status: 204 });
    });
    for (const event of events) await deliverLogout(w.env, { body: { event_id: event.id } });
    for (const [app, idToken] of Object.entries(ids)) {
        assert.equal(verified.get(app).sid, claims(idToken).sid);
        assert.equal(verified.get(app).sid, claims(ids.app).sid);
        assert.equal(verified.get(app).sub, claims(idToken).sub);
    }
});

test('continuation revokes old browser credentials and preserves live access, app codes and agent codes', async t => {
    const agent = await agentWorld(t), db = agent.env.DB.db;
    const authorize = await agent.authorize({ prompt: 'none' }, agent.cookie);
    const tokens = await exchange(agent, codeAt(authorize.headers.get('location')));
    const pending = await agent.authorize({ prompt: 'none' }, agent.cookie);
    const pendingCode = codeAt(pending.headers.get('location'));
    const flow = await agent.start();
    const consent = await agent.approve(flow);
    assert.equal(consent.status, 303, await consent.clone().text());
    const agentCode = codeAt(consent.headers.get('location'));
    const { jar: current } = await again(agent, agent.cookie, { prompt: 'login' });
    assert.equal((await get(agent, '/signed-in', agent.cookie)).status, 401);
    assert.equal((await get(agent, '/v1/me', agent.cookie)).status, 401);
    assert.equal((await get(agent, '/v1/me', current)).status, 200);
    const staleCsrf = merge(current, `__Host-vi_csrf=${agent.csrf}`);
    assert.equal((await api(agent, '/v1/account/sessions', { sid: 'others' }, staleCsrf)).status, 403);
    const userinfo = () => agent.call('/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal((await (await userinfo()).json()).sub, agent.user.id);
    assert.equal((await appToken(agent, pendingCode, 'other')).status, 400);
    assert.equal((await agent.exchange(agentCode, { code_verifier: 'x'.repeat(43) })).status, 400);
    const human = await exchange(agent, pendingCode);
    assert.equal(claims(human.id_token).sid, agent.signed.session.sid);
    const redeemed = await agent.exchange(agentCode);
    assert.equal(redeemed.status, 200, await redeemed.clone().text());
    assert.equal(claims((await redeemed.json()).access_token).sub, agent.user.id);
    assert.equal((await agent.exchange(agentCode)).status, 400);
    assert.equal(db.prepare('SELECT count(*) AS n FROM agent_codes').get().n, 0);
    assert.equal((await signOut(agent, current)).status, 303);
    assert.equal((await userinfo()).status, 401);
});

test('admission lost after issuing the fresh session leaves the old session and app associations untouched', async t => {
    const { w, db, jar, tokens } = await twoApps(t);
    const { browser, token } = await freshLink(w, jar);
    db.exec('UPDATE sessions SET last_seen=0'); // The continuation lookup must leave last_seen alone.
    const old = await sessionFor(db, browser), apps = sessionApps(db, old.sid);
    db.exec(`CREATE TRIGGER close_other_after_issue AFTER INSERT ON sessions BEGIN
        UPDATE clients SET signup_policy='invited' WHERE id='other'; END`);
    const response = await verifyLink(w, token, browser);
    assert.equal(response.status, 403, await response.clone().text());
    assert.equal((await response.json()).error, 'access_denied');
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.deepEqual(await sessionFor(db, browser), old);
    assert.deepEqual(sessionApps(db, old.sid), apps);
    assert.deepEqual(outbox(db), []);
    assert.equal((await get(w, '/v1/me', browser)).status, 200);
    const info = await w.call('/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal(info.status, 200);
});

test('a failed sid update rolls back the deletion and all dependent row moves', async t => {
    const { w, db, jar, tokens } = await twoApps(t);
    const pending = await w.authorize({ prompt: 'none' }, jar);
    const code = codeAt(pending.headers.get('location'));
    const { browser, token } = await freshLink(w, jar);
    const old = await sessionFor(db, browser), apps = sessionApps(db, old.sid);
    db.exec("CREATE TRIGGER refuse_sid BEFORE UPDATE OF sid ON sessions BEGIN SELECT RAISE(ABORT,'injected write failure'); END;");
    const response = await verifyLink(w, token, browser);
    assert.equal(response.status, 500, await response.clone().text());
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.deepEqual(await sessionFor(db, browser), old);
    assert.deepEqual(sessionApps(db, old.sid), apps);
    assert.equal((await w.call('/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } })).status, 200);
    assert.equal(claims((await exchange(w, code)).id_token).sid, old.sid);
});

test('password setup still retires the email-link row if it expires before continuation', async t => {
    const { w, db, jar } = await twoApps(t);
    db.exec(`UPDATE clients SET sign_in_methods='["password"]' WHERE id='other'`);
    const flow = await signInToOther(w, jar), browser = merge(jar, flow.cookie);
    const setup = await passwordSetup(t, w, flow, browser);
    const old = await sessionFor(db, setup);
    beforeSessionInsert(t, w.env.DB, () => db.prepare('UPDATE sessions SET expires_at=0 WHERE hash=?').run(old.hash));
    const response = await form(w, '/account/password', { csrf: cookieValue(setup, 'csrf'), request_id: flow.request_id, password }, setup);
    assert.equal(response.status, 303, await response.clone().text());
    assert.equal(await sessionFor(db, setup), undefined);
    const next = claims((await exchange(w, codeAt(response.headers.get('location')), 'other')).id_token);
    assert.notEqual(next.sid, old.sid);
    assert.equal((await sessionFor(db, merge(setup, cookieJar(response)))).sid, next.sid);
});

test('a sign-in awaiting a required second factor continues when its response sets cookies', async t => {
    const { w, db, jar } = await twoApps(t);
    const old = await sessionFor(db, jar);
    db.exec("UPDATE clients SET mfa='required' WHERE id='other'");
    const { browser, token } = await freshLink(w, jar);
    const response = await verifyLink(w, token, browser, { browser_response: true });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match((await response.json()).redirect, /\/account\/mfa\?request_id=/);
    const current = merge(browser, cookieJar(response));
    assert.equal((await sessionFor(db, current)).sid, old.sid);
    assert.equal((await sessionFor(db, current)).mfa_at, null);
    assert.equal(await sessionFor(db, jar), undefined);
    assert.equal(db.prepare('SELECT count(*) AS n FROM codes').get().n, 0);
    assert.equal((await signOut(w, current)).status, 303);
    assert.deepEqual(outbox(db), ['app']);
});

test('an email sign-up for another product continues the same person’s app session', async t => {
    const { w, db, jar } = await twoApps(t);
    db.exec(`UPDATE realms SET config=json_set(config,'$.signup','open','$.workspaces','on');
        UPDATE clients SET signup_policy='invited',workspaces='shared',product='other',self_signup='on' WHERE id='other'`);
    forgetRealms(w.env);
    const old = await sessionFor(db, jar);
    const { browser, token } = await freshLink(w, jar, { purpose: 'signup', workspace_name: 'New team' });
    assert.equal(db.prepare('SELECT purpose FROM magic_links').get().purpose, 'signup');
    const response = await verifyLink(w, token, browser);
    assert.equal(response.status, 303, await response.clone().text());
    const latest = await exchange(w, codeAt(response.headers.get('location')), 'other');
    assert.equal(claims(latest.id_token).sub, old.user_id);
    assert.equal(claims(latest.id_token).sid, old.sid);
    assert.equal(await sessionFor(db, jar), undefined);
    assert.equal((await signOut(w, merge(browser, cookieJar(response)))).status, 303);
    assert.deepEqual(outbox(db), ['app', 'other']);
});

test('a different person signing in leaves the first person’s browser session and apps intact', async t => {
    const { w, db, jar, tokens } = await twoApps(t);
    db.exec('UPDATE sessions SET last_seen=0');
    const { browser, token } = await freshLink(w, jar, { email: 'someone-else@example.com' });
    const old = await sessionFor(db, browser), apps = sessionApps(db, old.sid);
    const response = await verifyLink(w, token, browser);
    assert.equal(response.status, 303, await response.clone().text());
    const second = claims((await exchange(w, codeAt(response.headers.get('location')), 'other')).id_token);
    assert.notEqual(second.sid, old.sid);
    assert.notEqual(second.sub, old.user_id);
    assert.equal((await signOut(w, merge(browser, cookieJar(response)))).status, 303);
    assert.deepEqual(outbox(db), ['other']);
    assert.deepEqual(await sessionFor(db, jar), old);
    assert.deepEqual(sessionApps(db, old.sid), apps);
    const info = await w.call('/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal((await info.json()).sub, old.user_id);
});

for (const action of ['sign-out', 'administrator revocation', 'expiry']) {
    test(`${action} after the old session was read prevents continuation`, async t => {
        const { w, db, jar, tokens } = await twoApps(t);
        const admin = action === 'administrator revocation' ? await adminLogin(w) : null;
        const old = await sessionFor(db, jar);
        const { browser, token } = await freshLink(w, jar);
        let interleaved = false;
        beforeSessionInsert(t, w.env.DB, async () => {
            if (action === 'sign-out') assert.equal((await signOut(w, jar)).status, 303);
            else if (admin) assert.equal((await admin.post(`users/${old.user_id}/revoke-session`, { sid: old.sid })).status, 200);
            else db.prepare('UPDATE sessions SET expires_at=0 WHERE hash=?').run(old.hash);
            interleaved = true;
        });
        const response = await verifyLink(w, token, browser);
        assert.equal(response.status, 303, await response.clone().text());
        assert.ok(interleaved);
        const current = merge(browser, cookieJar(response));
        const next = claims((await exchange(w, codeAt(response.headers.get('location')), 'other')).id_token);
        assert.notEqual(next.sid, old.sid);
        assert.equal((await sessionFor(db, current)).sid, next.sid);
        assert.equal((await get(w, '/v1/me', current)).status, 200);
        assert.equal((await get(w, '/v1/me', jar)).status, 401);
        const info = await w.call('/userinfo', { headers: { authorization: `Bearer ${tokens.access_token}` } });
        assert.equal(info.status, 401);
        if (action !== 'expiry') {
            assert.equal(db.prepare('SELECT 1 FROM sessions WHERE sid=?').get(old.sid), undefined);
            assert.deepEqual(outbox(db), ['app']);
        }
    });
}

test('concurrent fresh sign-ins from one old cookie both succeed and only one takes its sid', { timeout: 5000 }, async t => {
    const { w, db, jar, tokens } = await twoApps(t);
    const old = await sessionFor(db, jar);
    const attempts = [];
    for (let i = 0; i < 2; i++) attempts.push(await freshLink(w, jar));
    let ready = 0;
    const { promise, resolve } = Promise.withResolvers();
    beforeSessionInsert(t, w.env.DB, async () => {
        if (++ready === 2) resolve();
        await promise;
    });
    const results = await Promise.all(attempts.map(async ({ token, browser }) => {
        const response = await verifyLink(w, token, browser);
        assert.equal(response.status, 303, await response.clone().text());
        const current = merge(browser, cookieJar(response));
        const id = claims((await exchange(w, codeAt(response.headers.get('location')), 'other')).id_token);
        const session = await sessionFor(db, current);
        assert.equal(session.sid, id.sid);
        return session;
    }));
    assert.equal(results.filter(row => row.sid === old.sid).length, 1);
    assert.notEqual(results[0].sid, results[1].sid);
    assert.equal(await sessionFor(db, jar), undefined);
    const access = db.prepare("SELECT session_hash FROM access_tokens WHERE client_id='app'").get();
    assert.equal(access.session_hash, results.find(row => row.sid === claims(tokens.id_token).sid).hash);
});

test('administrator sign-in sets fresh scope and MFA is required again, then app sign-in drops that scope', async t => {
    const { w, db, jar } = await twoApps(t);
    db.exec("INSERT INTO admins(realm_id,email,role,created) VALUES('default','person@example.com','realm',0)");
    const old = await sessionFor(db, jar);
    const { recovery } = await enrolMfa(w, jar, cookieValue(jar, 'csrf'));
    const adminPath = '/admin/api/clients';
    assert.equal((await get(w, adminPath, jar)).status, 403);
    const token = await magicToken(w, jar);
    const response = await verifyLink(w, token, jar, { admin_console: true, browser_response: true });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).redirect, w.env.ISSUER + '/admin');
    const admin = merge(jar, cookieJar(response));
    const scoped = await sessionFor(db, admin);
    assert.equal(scoped.sid, old.sid);
    assert.ok(scoped.admin_until > Date.now());
    assert.equal(scoped.mfa_at, null);
    assert.equal((await get(w, adminPath, jar)).status, 401);
    assert.equal((await (await get(w, adminPath, admin)).json()).error, 'mfa_required');
    const challenge = await form(w, '/mfa', { csrf: cookieValue(admin, 'csrf'), code: recovery[0], next: '/admin' }, admin);
    assert.equal(challenge.status, 303, await challenge.clone().text());
    assert.equal((await get(w, adminPath, admin)).status, 200);
    const app = await again(w, admin, { prompt: 'login' });
    const ordinary = await sessionFor(db, app.jar);
    assert.equal(ordinary.sid, old.sid);
    assert.equal(ordinary.admin_until, null);
    assert.equal(ordinary.mfa_at, null);
    assert.equal((await get(w, adminPath, app.jar)).status, 403);
    assert.equal((await get(w, adminPath, admin)).status, 401);
});

test('the account Sessions list shows one current browser and signing out others leaves it alone', async t => {
    const { w, db, jar, tokens } = await twoApps(t);
    const second = await again(w, jar, { prompt: 'login' });
    await exchange(w, second.code, 'other');
    const sid = claims(tokens.id_token).sid, path = '/v1/account/sessions';
    const read = async () => {
        const response = await get(w, path, second.jar);
        assert.equal(response.status, 200);
        return new Map((await response.json()).sessions.map(row => [row.sid, row.current]));
    };
    assert.deepEqual(await read(), new Map([[sid, true]]));
    const elsewhere = await login(w, t);
    const other = claims((await exchange(w, elsewhere.code)).id_token).sid;
    assert.deepEqual(await read(), new Map([[sid, true], [other, false]]));
    const response = await api(w, path, { sid: 'others' }, second.jar);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await read(), new Map([[sid, true]]));
    assert.equal((await get(w, '/v1/me', elsewhere.cookie)).status, 401);
    assert.deepEqual(sessionApps(db, sid).map(row => row.client_id), ['app', 'other']);
    assert.deepEqual(db.prepare('SELECT client_id,sid FROM logout_outbox').all().map(row => [row.client_id, row.sid]), [['app', other]]);
});

test('a session cookie issued by a different realm is ignored during sign-in', async t => {
    const { w, db, jar } = await twoApps(t);
    db.exec(`INSERT INTO realms(id,display_name,created) VALUES('foreign','Foreign',0);
        INSERT INTO users(id,email,email_verified,created,realm_id) VALUES('foreign-person','person@example.com',1,0,'foreign')`);
    const foreignEnv = realmEnv(w.env, db.prepare("SELECT * FROM realms WHERE id='foreign'").get());
    const foreignUser = db.prepare("SELECT * FROM users WHERE id='foreign-person'").get();
    const foreign = await issueSession(foreignEnv, foreignUser, 'email');
    const otherRealm = foreign.cookies.map(value => value.split(';')[0]).join('; ');
    const alienJar = merge(jar, otherRealm);
    const old = await sessionFor(db, alienJar);
    assert.equal((await get(w, '/v1/me', alienJar)).status, 401);
    const local = await again(w, alienJar, { prompt: 'login' });
    const next = claims((await exchange(w, local.code, 'other')).id_token);
    assert.notEqual(next.sid, old.sid);
    assert.notEqual(next.sub, old.user_id);
    assert.deepEqual(await sessionFor(db, alienJar), old);
    assert.equal((await get(w, '/v1/me', local.jar)).status, 200);
});

test('an app that signs in again under the same sid stays reachable by sign-out past the first 30 days', async t => {
    const { w, db, jar } = await twoApps(t), day = 86400000;
    db.prepare('UPDATE app_sessions SET created=created-?').run(29 * day);
    const back = await w.authorize({}, jar);
    assert.equal(back.status, 303);
    assert.equal((await w.exchange(new URL(back.headers.get('location')).searchParams.get('code'))).status, 200);
    const { created } = db.prepare("SELECT created FROM app_sessions WHERE client_id='app'").get();
    assert.ok(created > Date.now() - day, 'the exchange renewed the association');
    assert.equal((await signOut(w, jar)).status, 303);
    assert.deepEqual(outbox(db), ['app']);
});

test('sign-out still ends the session when a fresh sign-in moves it to a new token at the same moment', async t => {
    const { w, db, jar } = await twoApps(t), run = w.env.DB.batch.bind(w.env.DB);
    // Between sign-out reading the old cookie and its write, the fresh sign-in takes the sid over.
    w.env.DB.batch = statements => {
        w.env.DB.batch = run;
        db.exec("PRAGMA foreign_keys=OFF; UPDATE access_tokens SET session_hash='" + 'f'.repeat(64) + "'; UPDATE sessions SET hash='" + 'f'.repeat(64) + "'; PRAGMA foreign_keys=ON");
        return run(statements);
    };
    assert.equal((await signOut(w, jar)).status, 303);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
    assert.deepEqual(outbox(db), ['app']);
});

test('an ID token speaks for the person for 30 days, however long fresh sign-ins keep its sid', async t => {
    const { w, db, tokens } = await twoApps(t), client = { id: 'app' }, now = Date.now();
    assert.equal((await verifyActor(w.env, client, tokens.id_token)).user.email, 'person@example.com');
    db.prepare('UPDATE sessions SET expires_at=?').run(now + 60 * 86400000);
    t.mock.method(Date, 'now', () => now + 31 * 86400000);
    await assert.rejects(verifyActor(w.env, client, tokens.id_token), /does not name a live session/);
});
