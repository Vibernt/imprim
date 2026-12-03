import assert from 'node:assert/strict';
import test from 'node:test';
import worker, { limiterFor } from '../apps/server/src/worker.mjs';
import { getSession } from '../apps/server/src/auth/session.mjs';
import { storeProviderState } from '../apps/server/src/auth/provider-state.mjs';
import { completeAuthorization } from '../apps/server/src/oidc/requests.mjs';
import { randomToken } from '../apps/server/src/lib/crypto.mjs';
import { forgetRealms } from '../apps/server/src/realms/realm.mjs';
import { askForLink, assertRestart, emailLinkWorld, get, inspect, inspectPath, newBrowser, openLink } from './support/email-links.mjs';
import { count, refused, verify, verifyPath } from './support/signup.mjs';
import { begin, cookieJar, turnstile, world } from './support/world.mjs';
import { jarOf } from './support/workspace-join.mjs';

const boundError = 'Link is expired, used, or belongs to another browser.';
const deadLinkError = 'This link has expired or was already used. Ask for a new one.';
async function noLink(response, exact = deadLinkError) {
    assert.equal(response.status, 401, await response.clone().text());
    assert.equal(response.headers.get('set-cookie'), null);
    const error = await response.json();
    assert.deepEqual(error, { error: 'invalid_grant', error_description: exact });
}

test('explicit same_browser refuses foreign inspection and confirmation, preserving the original link', async t => {
    const w = await world(t, 'open', { emailLinks: 'same_browser' });
    turnstile(t);
    const flow = await askForLink(w, { turnstile: crypto.randomUUID() });
    const page = await openLink(w, flow.url), browser = cookieJar(page);
    assert.doesNotMatch(await page.text(), /<form|data-request-id=/);
    assert.equal(w.env.REALM.email_links, 'same_browser');
    assert.match(flow.mail.text, /Open this link in the browser where you started/);
    await noLink(await inspect(w, flow.token, browser), boundError);
    await noLink(await verify(w, { ...flow, cookie: browser }), boundError);
    assert.equal(count(w.env.DB.db, 'magic_links'), 1);
    assert.equal((await inspect(w, flow.token, flow.cookie)).status, 200);
    const signed = await verify(w, flow);
    assert.equal(signed.status, 303);
    assert.ok(new URL(signed.headers.get('location')).searchParams.get('code'));
});

test('the omitted setting lets an ordinary app link move to another browser', async t => {
    const w = await emailLinkWorld(t);
    w.db.exec("UPDATE realms SET config=json_remove(config,'$.email_links')");
    assert.equal(w.db.prepare("SELECT json_type(config,'$.email_links') AS type FROM realms").get().type, null);
    const flow = await askForLink(w), browser = await newBrowser(w);
    assert.match(flow.mail.text, /in any browser/);
    assert.deepEqual(await (await inspect(w, flow.token, browser)).json(), {
        app: 'Notes', email: 'person@example.com', purpose: 'sign_in', other_browser: true
    });
    const moved = await verify(w, { ...flow, cookie: browser }, { browser_response: true, inspected: true });
    assert.equal(moved.status, 200);
    assertRestart(w, (await moved.json()).redirect, flow.request_id);
    await noLink(await inspect(w, flow.token, browser));
});

for (const value of ['null', '"unknown"']) test(`live SQL excludes an explicit ${value} setting`, async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w), browser = await newBrowser(w);
    w.db.prepare("UPDATE realms SET config=json_set(config,'$.email_links',json(?))").run(value);
    await noLink(await inspect(w, flow.token, browser));
    await noLink(await verify(w, { ...flow, cookie: browser }, { inspected: true }));
    assert.equal(count(w.db, 'magic_links'), 1);
    assert.equal(count(w.db, 'sessions'), 0);
});

test('inspect uses AUTH_LIMITER and both endpoints require Origin, JSON and a browser cookie', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w), browser = await newBrowser(w);
    assert.equal(limiterFor('POST', inspectPath), 'AUTH_LIMITER');
    for (const path of [inspectPath, verifyPath]) {
        for (const origin of ['', 'https://foreign.example.com'])
            await refused(await w.post(path, { token: flow.token }, browser, { origin }), 403, 'origin');
        await refused(await w.post(path, { token: flow.token }, browser, { 'content-type': 'text/plain' }), 415, 'invalid_request');
        await noLink(await w.post(path, { token: flow.token }), 'Invalid sign-in link.');
    }
    await noLink(await verify(w, { ...flow, cookie: browser }, { browser_response: true }));
    assert.equal(count(w.db, 'magic_links'), 1);
    assert.equal(count(w.db, 'sessions'), 0);
    assert.equal(w.db.prepare('SELECT email_link_move_id FROM auth_requests').get().email_link_move_id, null);
});

for (const table of ['magic_links', 'auth_requests']) test(`a foreign browser cannot inspect or spend a link after ${table} expiry`, async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w);
    const original = { ...w.db.prepare('SELECT browser_hash,email_link_move_id FROM auth_requests').get() };
    w.db.exec(`UPDATE ${table} SET expires_at=0`);
    const browser = await newBrowser(w);
    await noLink(await inspect(w, flow.token, browser));
    await noLink(await verify(w, { ...flow, cookie: browser }));
    assert.equal(count(w.db, 'magic_links'), 1);
    assert.deepEqual({ ...w.db.prepare('SELECT browser_hash,email_link_move_id FROM auth_requests').get() }, original);
    assert.equal(count(w.db, 'sessions'), 0);
});

test('turning off any-browser stops already sent links from moving even with cached realm configuration', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w), browser = await newBrowser(w);
    assert.equal((await inspect(w, flow.token, browser)).status, 200);
    w.db.exec("UPDATE realms SET config=json_set(config,'$.email_links','same_browser') WHERE id='default'");
    await noLink(await inspect(w, flow.token, browser));
    await noLink(await verify(w, { ...flow, cookie: browser }));
    assert.equal(count(w.db, 'magic_links'), 1);
    const signed = await verify(w, flow);
    assert.ok(new URL(signed.headers.get('location')).searchParams.get('code'));
});

test('an opted-in second realm cannot inspect or confirm a first realm link', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w), origin = 'https://other.example.com';
    w.db.prepare(`INSERT INTO realms(id,issuer,display_name,config,created) VALUES('foreign',?,'Other','{"email_links":"any_browser"}',0)`).run(origin);
    forgetRealms(w.env);
    const call = (path, init) => worker.fetch(new Request(origin + path, init), w.env, {});
    const browser = cookieJar(await call('/login'));
    for (const path of [inspectPath, verifyPath]) {
        await noLink(await call(path, { method: 'POST', headers: { origin, 'content-type': 'application/json', cookie: browser },
            body: JSON.stringify({ token: flow.token }) }));
    }
    assert.equal(count(w.db, 'magic_links'), 1);
    assert.equal(count(w.db, 'sessions'), 0);
});

test('administrator links keep their copy and original binding in an any-browser realm', async t => {
    const w = await emailLinkWorld(t), cookie = await newBrowser(w);
    const flow = await askForLink(w, { flow: { cookie }, email: 'admin@example.com' });
    assert.match(flow.mail.text, /Open this link in the browser where you started/);
    assert.match(await (await get(w, '/admin/check-email', jarOf(cookie, flow.checkEmailCookie))).text(), /Open it in this browser/);
    const browser = await newBrowser(w);
    await noLink(await inspect(w, flow.token, browser));
    await noLink(await verify(w, { ...flow, cookie: browser }));
    assert.equal((await inspect(w, flow.token, cookie)).status, 200);
    const verified = await verify(w, flow);
    assert.equal(verified.status, 303);
    assert.ok(w.db.prepare('SELECT admin_until FROM sessions').get().admin_until > Date.now());
});

for (const field of ['agent_client_id', 'device_hash']) test(`${field} keeps email links bound even in an any-browser realm`, async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w);
    w.db.prepare(`UPDATE auth_requests SET ${field}=? WHERE id=?`).run('test-agent-device', flow.request_id);
    const page = await openLink(w, flow.url), browser = cookieJar(page);
    assert.doesNotMatch(await page.text(), /· Notes<\/title>/);
    await noLink(await inspect(w, flow.token, browser));
    await noLink(await verify(w, { ...flow, cookie: browser }));
    assert.equal(count(w.db, 'magic_links'), 1);
    assert.equal(w.db.prepare('SELECT email_link_move_id FROM auth_requests').get().email_link_move_id, null);
});

test('concurrent foreign confirmations create exactly one session', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w);
    const browsers = await Promise.all([newBrowser(w), newBrowser(w)]);
    const replies = await Promise.all(browsers.map(cookie => verify(w, { ...flow, cookie })));
    assert.deepEqual(replies.map(response => response.status).sort(), [303, 401]);
    await noLink(replies.find(response => response.status === 401));
    assertRestart(w, replies.find(response => response.status === 303).headers.get('location'), flow.request_id);
    assert.equal(count(w.db, 'sessions'), 1);
    assert.equal(count(w.db, 'magic_links'), 0);
});

test('another outstanding link cannot move the same request again or work in the asking browser', async t => {
    const w = await emailLinkWorld(t);
    w.db.exec(`UPDATE clients SET sign_in_methods='["email","password"]' WHERE id='app'`);
    const flow = await askForLink(w, { purpose: 'password' });
    const sibling = await askForLink(w, { flow, purpose: 'password' });
    const browser = await newBrowser(w), third = await newBrowser(w);
    assert.equal((await verify(w, { ...flow, cookie: browser })).status, 303);
    for (const cookie of [flow.cookie, browser, third]) {
        await noLink(await inspect(w, sibling.token, cookie));
        await noLink(await verify(w, { ...sibling, cookie }));
    }
    assert.equal(count(w.db, 'sessions'), 1);
    assert.equal(count(w.db, 'magic_links'), 1);
});

test('a failed claim rolls back the browser move and leaves the link usable', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w), browser = await newBrowser(w);
    const original = w.db.prepare('SELECT browser_hash FROM auth_requests').get().browser_hash;
    w.db.exec("CREATE TRIGGER test_abort_claim BEFORE DELETE ON magic_links BEGIN SELECT RAISE(ABORT,'test claim abort'); END");
    await refused(await verify(w, { ...flow, cookie: browser }), 500, 'server_error');
    const row = w.db.prepare('SELECT browser_hash,email_link_move_id FROM auth_requests').get();
    assert.deepEqual({ ...row }, { browser_hash: original, email_link_move_id: null });
    assert.equal(count(w.db, 'magic_links'), 1);
    assert.equal(count(w.db, 'sessions'), 0);
    w.db.exec('DROP TRIGGER test_abort_claim');
    assert.equal((await verify(w, { ...flow, cookie: browser })).status, 303);
});

for (const address of [null, 'https://foreign.example.com/start', 'javascript:alert(1)', 'https://id.example.com/%6cogin/?origin=app']) {
    test(`an unusable app start address sends the confirming browser to /signed-in (${address})`, async t => {
        const w = await emailLinkWorld(t);
        w.db.prepare("UPDATE clients SET initiate_login_uri=?,redirect_uris=json_insert(redirect_uris,'$[#]',?) WHERE id='app'")
            .run(address, w.env.ISSUER + '/callback');
        const flow = await askForLink(w), browser = await newBrowser(w), verified = await verify(w, { ...flow, cookie: browser });
        assert.equal(verified.status, 303);
        assert.equal(verified.headers.get('location'), w.env.ISSUER + '/signed-in');
        assert.equal(count(w.db, 'codes'), 0);
        const status = await get(w, '/signed-in', jarOf(browser, cookieJar(verified)));
        assert.equal(status.status, 200);
        assert.match(await status.text(), /You’re signed in/);
    });
}

test('SSO completion of an already moved row has one restart, with no code even on replay', async t => {
    const w = await emailLinkWorld(t);
    w.db.exec(`UPDATE clients SET sign_in_methods='["email","password"]' WHERE id='app'`);
    const flow = await askForLink(w, { flow: await begin(w, '', { max_age: '60' }), purpose: 'password' }), browser = await newBrowser(w);
    const original = w.db.prepare('SELECT * FROM auth_requests').get();
    const verified = await verify(w, { ...flow, cookie: browser });
    assert.equal(verified.status, 303);
    const env = { ...w.env };
    await assert.rejects(storeProviderState(env, original, { provider: 'github', state: randomToken(), browserNonce: randomToken(),
        verifier: randomToken(), nonce: null }), { code: 'browser_binding' });
    const request = new Request(w.env.ISSUER + '/authorize', { headers: { cookie: jarOf(browser, cookieJar(verified)) } });
    const session = await getSession(request, env);
    await assert.rejects(completeAuthorization({ ...env }, request, flow.request_id, { ...session, auth_time: session.auth_time - 61 }), { code: 'login_required' });
    const complete = () => completeAuthorization({ ...env }, request, flow.request_id, session);
    const outcomes = await Promise.allSettled([complete(), complete()]);
    assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1);
    assertRestart(w, outcomes.find(x => x.status === 'fulfilled').value.headers.get('location'), flow.request_id);
    await assert.rejects(complete, { code: 'browser_binding' });
});

test('the code insert rejects a move that commits after the JavaScript request lookup', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w);
    const db = w.env.DB, prepare = db.prepare;
    t.mock.method(db, 'prepare', sql => {
        if (sql.startsWith('INSERT INTO codes'))
            db.db.prepare('UPDATE auth_requests SET email_link_move_id=? WHERE id=?').run('concurrent-move', flow.request_id);
        return prepare(sql);
    });
    await refused(await verify(w, flow), 400, 'invalid_request');
    assert.equal(count(w.db, 'codes'), 0);
    assert.equal(w.db.prepare('SELECT email_link_move_id FROM auth_requests').get().email_link_move_id, 'concurrent-move');
});

test('a move cannot bypass the hinted subject, revoked admission or a barred platform address', async t => {
    const w = await emailLinkWorld(t), browser = await newBrowser(w);
    const hinted = await askForLink(w);
    w.db.prepare('UPDATE auth_requests SET hint_sub=? WHERE id=?').run('another-subject', hinted.request_id);
    await refused(await verify(w, { ...hinted, cookie: browser }), 401, 'login_required');
    const revoked = await askForLink(w);
    w.db.exec("UPDATE clients SET signup_policy='invited' WHERE id='app'");
    await refused(await verify(w, { ...revoked, cookie: browser }), 403, 'access_denied');
    w.db.exec("UPDATE clients SET signup_policy='open' WHERE id='app'");
    const platform = await askForLink(w);
    w.db.exec("INSERT INTO admins(realm_id,email,role,created) VALUES('default','person@example.com','platform',0)");
    const denied = await verify(w, { ...platform, cookie: browser });
    assert.equal(denied.status, 200);
    assert.match(denied.headers.get('content-type'), /text\/html/);
    assert.equal(denied.headers.get('set-cookie'), null);
    assert.equal(count(w.db, 'sessions'), 0);
    assert.equal(count(w.db, 'codes'), 0);
});
