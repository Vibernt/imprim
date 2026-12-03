import assert from 'node:assert/strict';
import { basic, cookieJar } from './world.mjs';
import { authenticator } from './webauthn.mjs';
import { githubProfile, providerCallback } from './provider-signup.mjs';
import { sha256 } from '../../apps/server/src/lib/crypto.mjs';

export const cookieValue = (jar, name) => jar.split('; ').find(pair => pair.startsWith(`__Host-vi_${name}=`))?.split('=')[1];
export const merge = (...jars) => Object.entries(Object.assign({}, ...jars.map(jar => Object.fromEntries(jar.split('; ').filter(Boolean).map(pair => {
    const at = pair.indexOf('='); return [pair.slice(0, at), pair.slice(at + 1)];
}))))).filter(([, value]) => value).map(pair => pair.join('=')).join('; ');
export const claims = jwt => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
export const codeAt = location => new URL(location).searchParams.get('code');
export const get = (w, path, cookie) => w.call(path, { headers: { cookie } });
export const form = (w, path, body, cookie = '', headers = {}) => w.call(path, { method: 'POST',
    headers: { origin: w.env.ISSUER, cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body) });
export const api = (w, path, body, jar, csrf = cookieValue(jar, 'csrf')) => w.post(path, body, jar, { 'x-csrf-token': csrf });

export async function magicToken(w, jar, { email = 'person@example.com', request_id, ...fields } = {}) {
    const count = w.mails.length;
    const response = await w.post('/v1/auth/magic/request', { email, request_id, turnstile: crypto.randomUUID(), ...fields }, jar);
    assert.equal(response.status, fields.purpose === 'signup' ? 202 : 200, await response.clone().text());
    await w.drain();
    assert.equal(w.mails.length, count + 1);
    return w.mails.at(-1).text.match(/#token=([A-Za-z0-9_-]+)/)[1];
}

export const appToken = (w, code, client) => form(w, '/token', { grant_type: 'authorization_code', code,
    redirect_uri: 'https://app.example/callback', code_verifier: w.verifier }, '', { authorization: basic(client) });

export async function exchange(w, code, client = 'app') {
    assert.ok(code);
    const response = await appToken(w, code, client);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
}

export async function sessionFor(db, jar) {
    return db.prepare('SELECT * FROM sessions WHERE hash=?').get(await sha256(cookieValue(jar, 'session')));
}

export async function registerPasskey(w, browser) {
    const device = await authenticator();
    const options = await (await api(w, '/account/passkeys/options', {}, browser)).json();
    const registered = await api(w, '/account/passkeys/register', { name: 'Laptop', ...await device.create(options.publicKey) }, browser);
    assert.equal(registered.status, 200, await registered.clone().text());
    return device;
}

export async function signInWithGithub(t, w, flow, browser) {
    githubProfile(t, { db: w.env.DB.db });
    const start = await get(w, `/v1/auth/github/start?request_id=${flow.request_id}`, browser);
    assert.equal(start.status, 303, await start.clone().text());
    const upstream = { method: 'github', url: new URL(start.headers.get('location')), cookie: merge(browser, cookieJar(start)) };
    assert.equal((await providerCallback(w, upstream, { cookie: browser })).status, 401);
    return providerCallback(w, upstream);
}

export async function passwordSetup(t, w, flow, browser) {
    const token = await magicToken(w, browser, { request_id: flow.request_id, purpose: 'password' });
    const verified = await w.post('/v1/auth/magic/verify', { token }, browser);
    assert.equal(verified.status, 303, await verified.clone().text());
    assert.match(verified.headers.get('location'), /\/account\/password\?request_id=/);
    t.mock.method(globalThis, 'fetch', async url => {
        assert.match(String(url), /^https:\/\/api\.pwnedpasswords\.com\/range\//);
        return new Response('0'.repeat(35) + ':1');
    });
    return merge(browser, cookieJar(verified));
}

// Control the interleaving while still executing every statement in the SQLite harness.
export function beforeSessionInsert(t, db, before) {
    const prepare = db.prepare, batch = db.batch, inserts = new WeakSet();
    t.mock.method(db, 'prepare', sql => {
        const statement = prepare(sql);
        if (!sql.startsWith('INSERT INTO sessions(')) return statement;
        return { ...statement, bind(...args) {
            const bound = statement.bind(...args);
            inserts.add(bound);
            return bound;
        } };
    });
    t.mock.method(db, 'batch', async statements => {
        if (statements.some(statement => inserts.has(statement))) await before();
        return batch(statements);
    });
}
