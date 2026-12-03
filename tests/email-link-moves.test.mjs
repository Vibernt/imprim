import assert from 'node:assert/strict';
import test from 'node:test';
import { assertFireMarkup, adminLogin, enrolMfa } from './support/admin.mjs';
import { githubProfile, providerCallback, startProvider } from './support/provider-signup.mjs';
import { askForLink, assertRestart, configureEmailLinks, emailLinkWorld, form, freshCode, get, inspect, newBrowser, openLink } from './support/email-links.mjs';
import { count, mint, person, refused, signupWorld, verify } from './support/signup.mjs';
import { begin, cookieJar } from './support/world.mjs';
import { addTeam, configureJoin, csrfOf, jarOf } from './support/workspace-join.mjs';
import { ensureUser } from '../apps/server/src/services/admission.mjs';
import { issueSession } from '../apps/server/src/auth/session.mjs';

const returnTo = (response, path) => {
    assert.equal(response.status, 303);
    const url = new URL(response.headers.get('location'));
    assert.equal(url.pathname, path);
    return url.pathname + url.search;
};

test('a foreign browser sees the app and address, then gets the sole session and starts a fresh authorization', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w, { flow: await begin(w, '', { ui_locales: 'fr' }) });
    assert.match(flow.mail.text, /dans n’importe quel navigateur/);
    assert.match(flow.mail.html, /Vous serez connecté dans le navigateur où vous ouvrez le lien/);
    const check = await get(w, '/check-email?request_id=' + flow.request_id, jarOf(flow.cookie, flow.checkEmailCookie));
    assert.match(await check.text(), /dans n’importe quel navigateur/);
    const hosted = await openLink(w, flow.url), html = await hosted.text(), browser = cookieJar(hosted);
    assertFireMarkup(html);
    assert.match(html, /<html lang="fr"/);
    assert.match(html, /· Notes<\/title>/);
    assert.match(html, /id="verify" disabled/);
    assert.doesNotMatch(html, /id="email-form"|name="request_id"/);
    assert.ok(!html.includes(flow.token) && !html.includes(person));
    assert.equal(count(w.db, 'magic_links'), 1);
    assert.equal(count(w.db, 'sessions'), 0);
    assert.equal(w.db.prepare('SELECT email_link_move_id FROM auth_requests WHERE id=?').get(flow.request_id).email_link_move_id, null);
    for (let i = 0; i < 2; i++) {
        const metadata = await inspect(w, flow.token, browser);
        assert.equal(metadata.status, 200);
        assert.equal(metadata.headers.get('cache-control'), 'no-store');
        assert.equal(metadata.headers.get('set-cookie'), null);
        assert.deepEqual(await metadata.json(), { email: person, app: 'Notes', purpose: 'sign_in', other_browser: true });
    }
    assert.equal(count(w.db, 'magic_links'), 1);
    const signed = await verify(w, { ...flow, cookie: browser }, { browser_response: true, inspected: true });
    assert.equal(signed.status, 200);
    assertRestart(w, (await signed.json()).redirect, flow.request_id);
    assert.equal(count(w.db, 'sessions'), 1);
    assert.equal(count(w.db, 'magic_links'), 0);
    assert.deepEqual(JSON.parse(w.db.prepare("SELECT detail FROM audit WHERE event='sign_in'").get().detail),
        { method: 'email', email_link_other_browser: true });
    await refused(await get(w, '/v1/me', flow.cookie), 401, 'login_required');
    const originalSso = await w.authorize({ prompt: 'none' }, flow.cookie);
    assert.equal(new URL(originalSso.headers.get('location')).searchParams.get('error'), 'login_required');
    await refused(await inspect(w, flow.token, browser), 401, 'invalid_grant');
    await refused(await verify(w, { ...flow, cookie: browser }), 401, 'invalid_grant');
    await freshCode(w, jarOf(browser, cookieJar(signed)));
});

test('an any-browser realm still returns a code directly to the browser that asked', async t => {
    const w = await emailLinkWorld(t), flow = await askForLink(w);
    assert.deepEqual(await (await inspect(w, flow.token, flow.cookie)).json(), { email: person, app: 'Notes', purpose: 'sign_in', other_browser: false });
    const signed = await verify(w, flow);
    assert.equal(signed.status, 303);
    const url = new URL(signed.headers.get('location'));
    assert.equal(url.searchParams.get('state'), 'rp-state');
    assert.ok(url.searchParams.get('code'));
    assert.deepEqual(JSON.parse(w.db.prepare("SELECT detail FROM audit WHERE event='sign_in'").get().detail), { method: 'email' });
});

test('open sign-up creates a workspace and restarts from a foreign browser', async t => {
    const w = configureEmailLinks(await signupWorld(t)), flow = await mint(w);
    assert.match(flow.mail.text, /works once, for 15 minutes, in any browser/);
    assert.match(flow.mail.text, /Ignore this email if you did not request it/);
    const browser = await newBrowser(w), signed = await verify(w, { ...flow, cookie: browser });
    assert.equal(signed.status, 303);
    assertRestart(w, signed.headers.get('location'), flow.request_id);
    assert.equal(count(w.db, 'workspaces'), 1);
    assert.equal(w.db.prepare('SELECT role FROM workspace_members').get().role, 'owner');
    await freshCode(w, jarOf(browser, cookieJar(signed)));
});

test('approval sign-up moves the waiting page and then sends the applicant to the app to sign in', async t => {
    const w = configureEmailLinks(await signupWorld(t, { realmSignup: 'approval' })), flow = await mint(w);
    const browser = await newBrowser(w), confirmed = await verify(w, { ...flow, cookie: browser });
    const path = returnTo(confirmed, '/signup-pending');
    assert.equal(confirmed.headers.get('set-cookie'), null);
    assert.equal(count(w.db, 'sessions'), 0);
    assert.equal(count(w.db, 'codes'), 0);
    assert.match(await (await get(w, path, browser)).text(), /Awaiting approval/);
    await refused(await get(w, path, flow.cookie), 403, 'browser_binding');
    await w.drain();
    const admin = await adminLogin(w), request = w.db.prepare('SELECT id FROM signup_requests').get();
    const approved = await admin.post(`signups/${request.id}/approve`);
    assert.equal(approved.status, 200, await approved.clone().text());
    await w.drain();
    const email = w.mails.find(mail => mail.to === person && /was approved/.test(mail.subject));
    assert.ok(email?.text.includes(w.db.prepare("SELECT initiate_login_uri FROM clients WHERE id='app'").get().initiate_login_uri));
    const next = await askForLink(w, { flow: await begin(w, browser, { state: 'approved-state' }) });
    const signed = await verify(w, next);
    assert.equal(signed.status, 303);
    const url = new URL(signed.headers.get('location'));
    assert.equal(url.searchParams.get('state'), 'approved-state');
    assert.equal((await w.exchange(url.searchParams.get('code'))).status, 200);
    await freshCode(w, jarOf(browser, cookieJar(signed)));
});

test('provider sign-up keeps OAuth in the asking browser and moves only the confirm-by-email step', async t => {
    const w = configureEmailLinks(await signupWorld(t));
    const calls = githubProfile(t, w), flow = await startProvider(w, 'github'), browser = await newBrowser(w);
    assert.equal((await providerCallback(w, flow, { cookie: browser })).status, 401);
    assert.equal(calls.length, 0);
    returnTo(await providerCallback(w, flow), '/check-email');
    const mail = w.mails.at(-1), token = mail.text.match(/#token=([\w-]+)/)[1];
    assert.match(mail.text, /works once, for 15 minutes, in any browser/);
    const signed = await verify(w, { token, cookie: browser });
    assert.equal(signed.status, 303);
    assertRestart(w, signed.headers.get('location'), flow.request_id);
    assert.equal(w.db.prepare('SELECT provider FROM user_identities').get().provider, 'github');
    await freshCode(w, jarOf(browser, cookieJar(signed)));
});

test('set-password proof and password setup stay in the confirming browser', async t => {
    const w = await emailLinkWorld(t);
    w.db.exec(`UPDATE clients SET sign_in_methods='["email","password"]' WHERE id='app'`);
    t.mock.method(globalThis, 'fetch', async url => {
        assert.match(String(url), /^https:\/\/api\.pwnedpasswords\.com\/range\/[A-F0-9]{5}$/);
        assert.equal(w.db.isTransaction, false);
        return new Response(`${'0'.repeat(35)}:0`);
    });
    const flow = await askForLink(w, { purpose: 'password' }), browser = await newBrowser(w);
    assert.match(flow.mail.text, /works once, for 15 minutes, in any browser/);
    const verified = await verify(w, { ...flow, cookie: browser }), path = returnTo(verified, '/account/password');
    const jar = jarOf(browser, cookieJar(verified));
    assert.equal((await get(w, path, flow.cookie)).status, 401);
    const settings = await get(w, path, jar);
    assert.equal(settings.status, 200);
    assert.match(settings.headers.get('content-security-policy'), /form-action 'self' https:\/\/app\.example https:\/\/app\.example\.com;/);
    assert.match(await settings.text(), /Set your password · Notes/);
    const saved = await form(w, '/account/password', { request_id: flow.request_id, csrf: csrfOf(jar), password: 'correct horse battery staple' }, jar);
    assert.equal(saved.status, 303);
    assertRestart(w, saved.headers.get('location'), flow.request_id);
    const claims = await freshCode(w, jarOf(browser, cookieJar(saved)));
    assert.deepEqual(claims.amr, ['pwd']);
});

test('a moved request still needs MFA and denies another browser even with an independent session', async t => {
    const w = await emailLinkWorld(t), user = await ensureUser(w.env, person);
    const original = await issueSession(w.env, user, 'email');
    const originalSession = jarOf(...original.cookies.map(value => value.split(';')[0]));
    const factor = await enrolMfa(w, originalSession, csrfOf(originalSession));
    w.db.exec(`UPDATE clients SET mfa='required',sign_in_methods='["email","github","password","passkey"]' WHERE id='app'`);
    const flow = await askForLink(w);
    const provider = await startProvider(w, 'github', { flow, signup: false });
    const options = await w.post('/v1/auth/passkey/options', { request_id: flow.request_id }, flow.cookie);
    assert.equal(options.status, 200);
    const { challenge } = (await options.json()).publicKey;
    const browser = await newBrowser(w), signed = await verify(w, { ...flow, cookie: browser });
    const path = returnTo(signed, '/mfa'), jar = jarOf(browser, cookieJar(signed));
    const row = w.db.prepare('SELECT browser_hash,email_link_move_id FROM auth_requests WHERE id=?').get(flow.request_id);
    assert.ok(row.email_link_move_id);
    assert.equal(count(w.db, 'codes'), 0);
    for (const step of ['/mfa', '/account/password', '/workspace-join', '/workspace-access', '/signup-pending', '/check-email', '/v1/auth/github/start']) {
        const caller = jarOf(flow.cookie, originalSession);
        await refused(await get(w, `${step}?request_id=${flow.request_id}`, caller), 403, 'browser_binding');
    }
    await refused(await w.post('/v1/auth/passkey/options', { request_id: flow.request_id }, flow.cookie), 403, 'browser_binding');
    const clientDataJSON = Buffer.from(JSON.stringify({ challenge })).toString('base64url');
    await refused(await w.post('/v1/auth/passkey/verify', { clientDataJSON }, browser), 400, 'invalid_grant');
    await refused(await w.post('/v1/auth/passkey/verify', { clientDataJSON }, flow.cookie), 403, 'browser_binding');
    await refused(await providerCallback(w, provider, { cookie: jarOf(browser, cookieJar(provider.response)) }), 401, 'invalid_grant');
    await refused(await providerCallback(w, provider), 401, 'invalid_grant');
    assert.equal((await get(w, path, jar)).status, 200);
    const fields = { request_id: flow.request_id, csrf: csrfOf(jar), recovery: '1', code: factor.recovery[0] };
    await refused(await form(w, '/mfa', { ...fields, csrf: 'wrong' }, jar), 403, 'csrf');
    const finished = await form(w, '/mfa', fields, jar);
    assert.equal(finished.status, 303);
    assertRestart(w, finished.headers.get('location'), flow.request_id);
    await refused(await form(w, '/mfa', fields, jar), 403, 'browser_binding');
    assert.equal((await freshCode(w, jar)).acr, 'urn:imprim:acr:mfa');
    await w.drain();
});

test('a workspace owner can join after a move and the app restarts with its new admission', async t => {
    const w = await emailLinkWorld(t, 'any_browser', 'invited'), user = await ensureUser(w.env, person);
    configureJoin(w.db, 'other', 'app');
    addTeam(w.db, 'team', user.id);
    const flow = await askForLink(w), browser = await newBrowser(w);
    const verified = await verify(w, { ...flow, cookie: browser }), path = returnTo(verified, '/workspace-join');
    const jar = jarOf(browser, cookieJar(verified));
    assert.match(await (await get(w, path, jar)).text(), /Choose a workspace/);
    assert.equal((await get(w, path, flow.cookie)).status, 401);
    const finished = await form(w, '/workspace-join', { request_id: flow.request_id, csrf: csrfOf(jar), action: 'join', workspace_id: 'team' }, jar);
    assert.equal(finished.status, 303);
    assertRestart(w, finished.headers.get('location'), flow.request_id);
    assert.equal(w.db.prepare("SELECT source FROM client_admissions WHERE client_id='app'").get().source, 'workspace');
    await freshCode(w, jar);
});

test('workspace access refusal after a move stays with the confirming browser', async t => {
    const w = await emailLinkWorld(t), user = await ensureUser(w.env, person);
    configureJoin(w.db, 'other', 'app');
    addTeam(w.db, 'team', user.id, { role: 'member' });
    w.db.exec("UPDATE clients SET mfa='required',join_workspaces='off' WHERE id='app'");
    const session = await issueSession(w.env, user, 'email');
    const existing = jarOf(...session.cookies.map(value => value.split(';')[0]));
    const factor = await enrolMfa(w, existing, csrfOf(existing));
    const flow = await askForLink(w), browser = await newBrowser(w);
    const primary = await verify(w, { ...flow, cookie: browser });
    returnTo(primary, '/mfa');
    w.db.exec("DELETE FROM client_admissions WHERE client_id='app'; UPDATE clients SET signup_policy='invited' WHERE id='app'");
    const jar = jarOf(browser, cookieJar(primary));
    const verified = await form(w, '/mfa', { request_id: flow.request_id, csrf: csrfOf(jar), recovery: '1', code: factor.recovery[0] }, jar);
    const path = returnTo(verified, '/workspace-access');
    assert.equal((await get(w, path, jar)).status, 200);
    await refused(await get(w, path, jarOf(flow.cookie, existing)), 403, 'browser_binding');
    const denied = await form(w, '/workspace-access', { csrf: csrfOf(jar), request_id: flow.request_id }, jar);
    assert.equal(denied.status, 303);
    const target = new URL(denied.headers.get('location'));
    assert.equal(target.searchParams.get('error'), 'access_denied');
    assert.equal(target.searchParams.get('code'), null);
    assert.equal(count(w.db, 'codes'), 0);
    await w.drain();
});
