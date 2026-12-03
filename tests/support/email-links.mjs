import assert from 'node:assert/strict';
import { challengeOf } from '../../apps/server/src/lib/crypto.mjs';
import { forgetRealms } from '../../apps/server/src/realms/realm.mjs';
import { begin, cookieJar, world } from './world.mjs';
import { count, person, requestPath } from './signup.mjs';

export const inspectPath = '/v1/auth/magic/inspect';
export const appStart = 'https://app.example.com/start?source=mail';

export function configureEmailLinks(w, mode = 'any_browser') {
    const db = w.env.DB.db;
    db.prepare("UPDATE realms SET config=json_set(json_remove(config,'$.turnstile'),'$.email_links',?) WHERE id='default'").run(mode);
    db.prepare(`UPDATE clients SET initiate_login_uri=?,redirect_uris=json_insert(redirect_uris,'$[#]',?),branding='{"name":"Notes"}' WHERE id='app'`)
        .run(appStart, 'https://app.example.com/callback');
    forgetRealms(w.env);
    return { ...w, db };
}

export async function emailLinkWorld(t, mode, policy) {
    return configureEmailLinks(await world(t, policy), mode);
}

export async function askForLink(w, { flow, email = person, ...fields } = {}) {
    flow ??= await begin(w);
    const before = w.mails.length;
    const requested = await w.post(requestPath, { request_id: flow.request_id, email, browser_page: true, ...fields }, flow.cookie);
    assert.equal(requested.status, fields.purpose === 'signup' ? 202 : 200, await requested.clone().text());
    await w.drain();
    const mail = w.mails.slice(before).find(message => message.to === email);
    assert.ok(mail, 'A link was sent');
    const url = new URL(mail.text.match(/https:\/\/\S+#token=[\w-]+/)[0]);
    return { ...flow, mail, url, token: new URLSearchParams(url.hash.slice(1)).get('token'), checkEmailCookie: cookieJar(requested) };
}

export const get = (w, path, cookie = '', headers = {}) => w.call(path, { headers: { cookie, ...headers } });
export const openLink = (w, url, cookie) => get(w, url.pathname + url.search, cookie);
export const newBrowser = async w => cookieJar(await get(w, '/login'));
export const inspect = (w, token, cookie, headers) => w.post(inspectPath, { token }, cookie, headers);
export const form = (w, path, body, cookie) => w.call(path, { method: 'POST', headers: {
    'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie
}, body: new URLSearchParams(body) });

export function assertRestart(w, location, requestId) {
    const expected = new URL(appStart);
    expected.searchParams.set('iss', w.env.ISSUER);
    assert.equal(location, expected.href);
    assert.equal(count(w.db, 'codes'), 0);
    assert.equal(w.db.prepare('SELECT 1 FROM auth_requests WHERE id=?').get(requestId), undefined);
}

export async function freshCode(w, cookie, expectedEmail = person) {
    const verifier = 'f'.repeat(43), state = 'new-state', nonce = 'new-nonce';
    const response = await w.authorize({ prompt: 'none', state, nonce, code_challenge: await challengeOf(verifier) }, cookie);
    assert.equal(response.status, 303, await response.clone().text());
    const url = new URL(response.headers.get('location'));
    assert.equal(url.searchParams.get('state'), state);
    const code = url.searchParams.get('code');
    assert.ok(code, url.href);
    const exchanged = await w.exchange(code, { code_verifier: verifier });
    assert.equal(exchanged.status, 200, await exchanged.clone().text());
    const { id_token } = await exchanged.json();
    const claims = JSON.parse(Buffer.from(id_token.split('.')[1], 'base64url'));
    assert.equal(claims.nonce, nonce);
    assert.equal(claims.email, expectedEmail);
    return claims;
}
