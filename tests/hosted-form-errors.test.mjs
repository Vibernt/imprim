import assert from 'node:assert/strict';
import test from 'node:test';
import { currentStep, fromBase32, totpAt } from '../apps/server/src/auth/totp.mjs';
import { csrfOf } from './support/workspace-join.mjs';
import { login, world } from './support/world.mjs';

const browser = { accept: 'text/html' };
const form = (w, path, body, cookie, headers = browser) => w.call(path, {
    method: 'POST', headers: { cookie, origin: w.env.ISSUER, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body)
});
const errorCode = async (response, status, code) => {
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, code);
};

test('a wrong hosted authenticator code keeps the same setup and only returns it to its owner', async t => {
    const w = await world(t);
    const { cookie } = await login(w, t);
    const other = await login(w, t, 'other@example.com');
    const post = (action, body, headers) => form(w, '/account/mfa', { action, csrf: csrfOf(cookie), ...body }, cookie, headers);
    const start = await post('start');
    assert.equal(start.status, 200);
    const markup = await start.text();
    const factor_id = markup.match(/name="factor_id" value="([^"]+)"/)[1];
    const secret = markup.match(/id="totp-secret">([^<]+)/)[1];
    const input = { factor_id, name: 'Work phone', code: 'wrong' };
    await errorCode(await post('confirm', input, { accept: 'application/json' }), 400, 'invalid_grant');
    const foreign = await form(w, '/account/mfa', { action: 'confirm', csrf: csrfOf(other.cookie), ...input }, other.cookie);
    assert.equal(foreign.status, 404);
    assert.doesNotMatch(await foreign.text(), /totp-secret|Work phone/);
    const badCsrf = await post('confirm', { ...input, csrf: 'wrong' });
    assert.equal(badCsrf.status, 403);
    assert.doesNotMatch(await badCsrf.text(), /totp-secret/);
    const retry = await post('confirm', input);
    assert.equal(retry.status, 400);
    assert.match(retry.headers.get('content-type'), /^text\/html/);
    const page = await retry.text();
    assert.ok(page.includes(`id="totp-secret">${secret}`) && page.includes(`name="factor_id" value="${factor_id}"`));
    assert.match(page, /name="name" value="Work phone"/);
    assert.match(page, /id="code"[^>]*aria-invalid="true" aria-describedby="code-error"/);
    assert.match(page, /id="code-error"[^>]*>.*That code didn’t work/);
    assert.equal(w.env.DB.db.prepare('SELECT confirmed FROM mfa_factors WHERE id=?').get(factor_id).confirmed, 0);
    const code = await totpAt(fromBase32(secret.replaceAll(' ', '')), currentStep());
    const confirmed = await post('confirm', { ...input, code });
    assert.equal(confirmed.status, 200);
    assert.match(await confirmed.text(), /Save recovery codes/);
    await errorCode(await post('confirm', { ...input, code }, { accept: 'application/json' }), 400, 'invalid_request');
});

test('a stale browser logout form goes to the signed-out page and writes no logout event', async t => {
    const w = await world(t);
    const { cookie } = await login(w, t);
    const body = { csrf: csrfOf(cookie), client_id: 'app', post_logout_redirect_uri: 'https://app.example/bye' };
    const post = headers => form(w, '/logout', body, cookie, headers);
    const csrf = await form(w, '/logout', { ...body, csrf: '' }, cookie);
    assert.equal(csrf.status, 403);
    assert.match(csrf.headers.get('content-type'), /^text\/html/);
    w.env.DB.db.exec('UPDATE sessions SET expires_at=0');
    assert.equal((await post({ ...browser, origin: 'https://other.example' })).status, 403);
    await errorCode(await post({ accept: 'application/json' }), 403, 'csrf');
    const stale = await post(browser);
    assert.equal(stale.status, 303);
    assert.equal(stale.headers.get('location'), w.env.ISSUER + '/signed-out');
    assert.match(await (await w.call('/signed-out')).text(), /You’re signed out/);
    assert.equal(w.env.DB.db.prepare("SELECT count(*) AS n FROM audit WHERE event='sign_out'").get().n, 0);
});

test('other hosted form refusals render HTML only when a browser requests it', async t => {
    const w = await world(t);
    for (const [path, status, code] of [
        ['/login', 400, 'invalid_request'], ['/account/mfa', 401, 'login_required'],
        ['/account/passkeys/remove', 401, 'login_required'], ['/account/email/confirm', 401, 'login_required']
    ]) {
        const response = await form(w, path, {}, '');
        assert.equal(response.status, status, path);
        assert.match(response.headers.get('content-type'), /^text\/html/, path);
        await errorCode(await form(w, path, {}, '', { accept: 'application/json' }), path === '/login' ? 404 : status,
            path === '/login' ? 'not_found' : code);
    }
});

test('a console second-factor form whose session expired still shows a console page', async t => {
    const w = await world(t);
    for (const path of ['/mfa', '/account/mfa']) {
        const response = await form(w, path, { next: '/admin' }, '');
        assert.equal(response.status, 401);
        const page = await response.text();
        assert.match(page, /data-theme="dark"/);
        assert.match(page, /href="\/admin\/login"/);
        assert.doesNotMatch(page, /theme\.css/);
    }
});
