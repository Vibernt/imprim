// Bucket 2 (hosted pages) and Bucket 3 (Worker cleanups) regression tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { ICONS } from 'fire-design/fire/js/icons.js';
import { limiterFor } from '../apps/server/src/worker.mjs';
import { yourApps, listedApps } from '../apps/server/src/pages/app-list.mjs';
import { ownIdToken } from '../apps/server/src/oidc/logout-hint.mjs';
import { forgetJwks, revokeKeyNow } from '../apps/server/src/oidc/keys.mjs';
import { githubProfile } from '../apps/server/src/auth/github-profile.mjs';
import { hashPassword } from '../apps/server/src/auth/password-hash.mjs';
import { safeAdminNext } from '../apps/server/src/pages/console-layout.mjs';
import { safeNext } from '../apps/server/src/auth/mfa-challenge.mjs';
import { currentStep, fromBase32, totpAt } from '../apps/server/src/auth/totp.mjs';
import { adminLogin, assertFireMarkup, enrolMfa } from './support/admin.mjs';
import { authenticator } from './support/webauthn.mjs';
import { begin, cookieJar, login, turnstile, world } from './support/world.mjs';

const htmlHeaders = { accept: 'text/html' };
const jarOf = (...parts) => parts.filter(Boolean).join('; ');
const csrfOf = jar => jar.match(/__Host-vi_csrf=([^;]+)/)[1];
const formPost = (w, path, body, cookie = '', headers = {}) => w.call(path, {
    method: 'POST',
    headers: { ...htmlHeaders, cookie, origin: w.env.ISSUER, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body)
});

function makeEl(tag, { id = '', role = null, hidden = false, attrs = {}, parent = null } = {}) {
    const map = new Map(Object.entries({ ...(role ? { role } : {}), ...attrs }));
    const el = {
        tagName: tag.toUpperCase(),
        id,
        className: attrs.class || '',
        hidden,
        disabled: false,
        type: attrs.type || '',
        textContent: '',
        innerHTML: '',
        dataset: {},
        children: [],
        parentElement: parent,
        handlers: {},
        focused: false,
        elements: { namedItem: () => null },
        getAttribute(name) { return map.has(name) ? map.get(name) : null; },
        setAttribute(name, value) { map.set(name, String(value)); if (name === 'class') this.className = String(value); },
        removeAttribute(name) { map.delete(name); },
        hasAttribute(name) { return map.has(name); },
        append(...nodes) {
            for (const n of nodes) { n.parentElement = this; this.children.push(n); }
        },
        closest(selector) {
            if (selector === '.fd-field' && this.className.split(/\s+/).includes('fd-field')) return this;
            return this.parentElement?.closest?.(selector) ?? null;
        },
        querySelector(selector) {
            for (const child of this.children) {
                if (selector === 'span' && child.tagName === 'SPAN') return child;
                if (selector === '.fd-callout-icon' && child.className.split(/\s+/).includes('fd-callout-icon')) return child;
                const nested = child.querySelector?.(selector);
                if (nested) return nested;
            }
            return null;
        },
        querySelectorAll() { return []; },
        addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
        dispatch(type) { for (const fn of (this.handlers[type] || []).splice(0)) fn({ target: this, preventDefault() {} }); },
        focus() { this.focused = true; }
    };
    return el;
}

// ============================================================================
// Bucket 2.1: JS-off POST /login (magic link, password, inline errors, security boundaries)
// ============================================================================

test('JS-off POST /login handles magic links, passwords, inline errors, and enforces all security boundaries', async t => {
    const w = await world(t, 'open');
    const db = w.env.DB.db;
    turnstile(t);
    db.exec(`UPDATE clients SET sign_in_methods='["email","password"]' WHERE id='app'`);
    assert.equal(limiterFor('POST', '/login'), 'AUTH_LIMITER');

    const flow = await begin(w);
    const loginHtml = await (await w.call(`/login?request_id=${flow.request_id}`, { headers: { ...htmlHeaders, cookie: flow.cookie } })).text();
    assert.match(loginHtml, /id="password-sign-in"[^>]*name="action"[^>]*value="password"|name="action"[^>]*id="password-sign-in"[^>]*value="password"/);
    assert.match(loginHtml, /id="send-link"[^>]*name="action"[^>]*value="link"|name="action"[^>]*id="send-link"[^>]*value="link"/);
    assertFireMarkup(loginHtml.replace('class="cf-turnstile"', ''));

    // Negative: JSON Accept header still gets 404 not_found
    const jsonResp = await formPost(w, '/login', { request_id: flow.request_id, email: 'person@example.com' }, flow.cookie, { accept: 'application/json' });
    assert.equal(jsonResp.status, 404);
    assert.equal((await jsonResp.json()).error, 'not_found');

    // Negative: cross-origin POST refused with 403 and no mail
    const badOrigin = await formPost(w, '/login', { request_id: flow.request_id, email: 'person@example.com', 'cf-turnstile-response': crypto.randomUUID(), action: 'link' }, flow.cookie, { origin: 'https://evil.example' });
    assert.equal(badOrigin.status, 403);
    await w.drain();
    assert.equal(w.mails.length, 0);

    // Negative: missing browser cookie refused with 403 and no mail
    const noCookie = await formPost(w, '/login', { request_id: flow.request_id, email: 'person@example.com', 'cf-turnstile-response': crypto.randomUUID(), action: 'link' }, '');
    assert.equal(noCookie.status, 403);
    await w.drain();
    assert.equal(w.mails.length, 0);

    // Negative: missing request_id cannot trigger admin console magic link via /login
    const noReqId = await formPost(w, '/login', { email: 'admin@example.com', 'cf-turnstile-response': crypto.randomUUID(), action: 'link' }, flow.cookie);
    assert.equal(noReqId.status, 400);
    await w.drain();
    assert.equal(w.mails.length, 0);

    // Negative inline: missing Turnstile renders inline error on sign-in page (status 400, visible #message-box)
    const noTurnstile = await formPost(w, '/login', { request_id: flow.request_id, email: 'person@example.com', action: 'link' }, flow.cookie);
    assert.equal(noTurnstile.status, 400);
    const noTurnstileHtml = await noTurnstile.text();
    assert.match(noTurnstileHtml, /id="message-box" tabindex="-1" data-tone="danger" role="alert"/);
    assert.match(noTurnstileHtml, /Complete the check below/);
    assertFireMarkup(noTurnstileHtml.replace('class="cf-turnstile"', ''));

    // Negative inline: invalid email renders inline field error on email input
    const badEmail = await formPost(w, '/login', { request_id: flow.request_id, email: 'not-an-email', 'cf-turnstile-response': crypto.randomUUID(), action: 'link' }, flow.cookie);
    assert.equal(badEmail.status, 400);
    const badEmailHtml = await badEmail.text();
    assert.match(badEmailHtml, /id="email"[^>]*aria-invalid="true"[^>]*aria-describedby="email-error"/);
    assert.match(badEmailHtml, /<p class="fd-field-error" role="alert" id="email-error">.*<span>Enter a full email address/);
    assertFireMarkup(badEmailHtml.replace('class="cf-turnstile"', ''));

    // Positive magic link: JS-off POST /login redirects 303 to /check-email?request_id=... and sends mail
    const okMagic = await formPost(w, '/login', { request_id: flow.request_id, email: 'person@example.com', 'cf-turnstile-response': crypto.randomUUID(), action: 'link' }, flow.cookie);
    assert.equal(okMagic.status, 303);
    assert.equal(okMagic.headers.get('location'), `/check-email?request_id=${flow.request_id}`);
    const checkHtml = await (await w.call(okMagic.headers.get('location'), { headers: { ...htmlHeaders, cookie: jarOf(flow.cookie, cookieJar(okMagic)) } })).text();
    assert.match(checkHtml, /person@example\.com/);
    await w.drain();
    assert.equal(w.mails.length, 1);
    assert.equal(w.mails[0].to, 'person@example.com');

    // Set up user with password for JS-off password sign-in
    const stored = await hashPassword('correct horse battery staple');
    db.prepare("INSERT INTO users(id,realm_id,email,email_verified,status,created) VALUES('u-pw','default','pw@example.com',1,'active',0)").run();
    db.prepare("INSERT INTO user_passwords(user_id,algorithm,iterations,salt,hash,created,updated) VALUES('u-pw',?,?,?,?,0,0)").run(stored.algorithm, stored.iterations, stored.salt, stored.hash);

    const pwFlow = await begin(w);
    // Negative inline: missing password
    const missingPw = await formPost(w, '/login', { request_id: pwFlow.request_id, email: 'pw@example.com', password: '', action: 'password', 'cf-turnstile-response': crypto.randomUUID() }, pwFlow.cookie);
    assert.equal(missingPw.status, 400);
    assert.match(await missingPw.text(), /id="password-error"/);

    // Negative inline: wrong password renders inline password error without echoing secret
    const wrongPw = await formPost(w, '/login', { request_id: pwFlow.request_id, email: 'pw@example.com', password: 'wrong-secret-password', action: 'password', 'cf-turnstile-response': crypto.randomUUID() }, pwFlow.cookie);
    assert.equal(wrongPw.status, 401);
    const wrongPwHtml = await wrongPw.text();
    assert.match(wrongPwHtml, /id="password"[^>]*aria-invalid="true"/);
    assert.match(wrongPwHtml, /id="password-error"/);
    assert.doesNotMatch(wrongPwHtml, /wrong-secret-password/);

    // Positive password: JS-off POST /login redirects 303 straight to client callback with code
    const okPw = await formPost(w, '/login', { request_id: pwFlow.request_id, email: 'pw@example.com', password: 'correct horse battery staple', action: 'password', 'cf-turnstile-response': crypto.randomUUID() }, pwFlow.cookie);
    assert.equal(okPw.status, 303);
    const cb = new URL(okPw.headers.get('location'));
    assert.equal(cb.origin + cb.pathname, 'https://app.example/callback');
    assert.ok(cb.searchParams.get('code'));
});

// ============================================================================
// Bucket 2.2: Orphaned "or" divider hidden when passkeys are unsupported
// ============================================================================

test('hiding unsupported passkey button also hides orphaned "or" dividers without affecting valid ones', async t => {
    const w = await world(t);
    const passkeyJs = await (await w.call('/assets/passkey.js')).text();
    const signInJs = await (await w.call('/assets/sign-in.js')).text();

    function runPasskey(layout, id = 'passkey-sign-in') {
        const section = makeEl('section', { id: 'request' });
        const byId = new Map([['request', section]]);
        const nodes = layout.map((kind, i) => {
            if (kind === 'sep') return makeEl('div', { id: `sep-${i}`, role: 'separator' });
            if (kind === 'passkey') { const el = makeEl('button', { id }); byId.set(id, el); return el; }
            const el = makeEl(kind === 'form' ? 'form' : 'a', { id: `${kind}-${i}` });
            byId.set(el.id, el);
            return el;
        });
        section.append(...nodes);
        runInNewContext(passkeyJs, {
            window: {},
            document: { getElementById: key => byId.get(key) || null, cookie: '' },
            URLSearchParams
        });
        return nodes;
    }

    // [form, sep, passkey] -> both passkey and sep hidden
    const c1 = runPasskey(['form', 'sep', 'passkey']);
    assert.equal(c1[0].hidden, false);
    assert.equal(c1[1].hidden, true);
    assert.equal(c1[2].hidden, true);
    assert.equal(c1[2].getAttribute('data-passkey-unavailable'), '1');

    // [passkey, sep, form] -> both passkey and sep hidden
    const c2 = runPasskey(['passkey', 'sep', 'form']);
    assert.equal(c2[0].hidden, true);
    assert.equal(c2[1].hidden, true);
    assert.equal(c2[2].hidden, false);

    // [passkey, sep1, form, sep2, github] -> sep1 hidden, sep2 stays visible
    const c3 = runPasskey(['passkey', 'sep', 'form', 'sep', 'github']);
    assert.equal(c3[0].hidden, true);
    assert.equal(c3[1].hidden, true);
    assert.equal(c3[2].hidden, false);
    assert.equal(c3[3].hidden, false);
    assert.equal(c3[4].hidden, false);

    // [form, sep, passkey, github] -> sep stays visible because github remains
    const c4 = runPasskey(['form', 'sep', 'passkey', 'github']);
    assert.equal(c4[1].hidden, false);
    assert.equal(c4[2].hidden, true);
    assert.equal(c4[3].hidden, false);

    // /mfa [form, sep, passkey-mfa] -> sep hidden
    const c5 = runPasskey(['form', 'sep', 'passkey'], 'passkey-mfa');
    assert.equal(c5[1].hidden, true);
    assert.equal(c5[2].hidden, true);

    // Toggling to signup view and back to sign-in keeps unavailable passkey and orphaned divider hidden
    const section = makeEl('section', { id: 'request' });
    const emailForm = makeEl('form', { id: 'email-form' });
    const emailInput = makeEl('input', { id: 'email' });
    emailForm.elements = { namedItem: name => name === 'email' ? emailInput : null };
    const sep = makeEl('div', { id: 'sep', role: 'separator' });
    const passkey = makeEl('button', { id: 'passkey-sign-in' });
    section.append(emailForm, sep, passkey);
    const byId = new Map([
        ['request', section], ['email-form', emailForm], ['email', emailInput], ['passkey-sign-in', passkey],
        ['signup-fields', makeEl('div', { id: 'signup-fields', hidden: true })],
        ['open-signup', makeEl('button', { id: 'open-signup' })],
        ['close-signup', makeEl('button', { id: 'close-signup', hidden: true })],
        ['send-signup', makeEl('button', { id: 'send-signup', hidden: true })],
        ['sign-in-actions', makeEl('div', { id: 'sign-in-actions' })],
        ['sign-in-head', makeEl('header', { id: 'sign-in-head' })],
        ['signup-head', makeEl('div', { id: 'signup-head', hidden: true })],
        ['open-signup-line', makeEl('p', { id: 'open-signup-line' })],
        ['message-box', makeEl('div', { id: 'message-box', hidden: true })]
    ]);
    const doc = { getElementById: key => byId.get(key) || null, cookie: '' };
    runInNewContext(passkeyJs, { window: {}, document: doc, URLSearchParams });
    runInNewContext(signInJs, { window: {}, document: doc, URLSearchParams, location: { hash: '', pathname: '/login', search: '' }, history: { replaceState() {} } });
    byId.get('open-signup').dispatch('click');
    byId.get('close-signup').dispatch('click');
    assert.equal(passkey.hidden, true);
    assert.equal(sep.hidden, true);
});

// ============================================================================
// Bucket 2.3: Dynamic JS error DOM parity (browser-feedback.mjs)
// ============================================================================

test('browser-feedback fieldError and tell match SSR Fire callout and field-error DOM structure', async t => {
    const w = await world(t);
    const script = await (await w.call('/assets/sign-in.js')).text();

    const fieldWrap = makeEl('div', { attrs: { class: 'fd-field' } });
    const emailInput = makeEl('input', { id: 'email', attrs: { 'aria-describedby': 'email-hint' } });
    fieldWrap.append(emailInput);

    const emailForm = makeEl('form', { id: 'email-form' });
    emailForm.elements = { namedItem: name => name === 'email' ? emailInput : null };

    const msgBox = makeEl('div', { id: 'message-box', hidden: true });
    const msgIcon = makeEl('svg', { attrs: { class: 'fd-icon fd-callout-icon' } });
    const msgTitle = makeEl('p', { id: 'message-title', hidden: true });
    const msgBody = makeEl('p', { id: 'message' });
    msgBox.append(msgIcon, msgTitle, msgBody);

    const byId = new Map([
        ['email-form', emailForm], ['email', emailInput],
        ['message-box', msgBox], ['message-title', msgTitle], ['message', msgBody]
    ]);
    const document = {
        cookie: '',
        getElementById: key => byId.get(key) || null,
        createElement(tag) {
            const el = makeEl(tag);
            const orig = Object.getOwnPropertyDescriptor(el, 'id');
            Object.defineProperty(el, 'id', {
                get() { return orig.value; },
                set(v) { orig.value = v; byId.set(v, el); }
            });
            return el;
        },
        createElementNS(_ns, tag) { return makeEl(tag); },
        documentElement: { lang: 'en' }
    };

    runInNewContext(script, {
        document, window: {}, URLSearchParams,
        location: { hash: '', pathname: '/login', search: '' },
        history: { replaceState() {} }
    });

    // Trigger invalid event -> fieldError()
    emailInput.dispatch('invalid');
    const note = byId.get('email-error');
    assert.ok(note, 'creates id="email-error" matching SSR field()');
    assert.equal(note.className, 'fd-field-error');
    assert.equal(note.getAttribute('role'), 'alert');
    assert.equal(note.parentElement, fieldWrap);
    const svg = note.children.find(c => c.tagName === 'SVG');
    assert.ok(svg, 'includes circle-alert SVG icon');
    assert.equal(svg.getAttribute('class'), 'fd-icon');
    assert.equal(svg.getAttribute('data-size'), '14');
    assert.equal(svg.getAttribute('aria-hidden'), 'true');
    assert.equal(svg.innerHTML, ICONS['circle-alert']);
    const span = note.querySelector('span');
    assert.ok(span && /Enter a full email address/.test(span.textContent));
    assert.equal(emailInput.getAttribute('aria-invalid'), 'true');
    assert.equal(emailInput.getAttribute('aria-describedby'), 'email-hint email-error');
    assert.equal(emailInput.focused, true);

    // Input event clears error and restores original aria-describedby
    emailInput.dispatch('input');
    assert.equal(note.hidden, true);
    assert.equal(emailInput.getAttribute('aria-invalid'), null);
    assert.equal(emailInput.getAttribute('aria-describedby'), 'email-hint');

    // Second invalid event reuses the exact same #email-error node (no duplicate)
    emailInput.dispatch('invalid');
    assert.equal(fieldWrap.children.filter(c => c.id === 'email-error').length, 1);

    // Verify passkey.js tell() switches callout icon between info (cancelled) and circle-alert (danger)
    const passkeyScript = await (await w.call('/assets/passkey.js')).text();
    const pkBtn = makeEl('button', { id: 'passkey-sign-in' });
    pkBtn.dataset.requestId = 'req1';
    byId.set('passkey-sign-in', pkBtn);
    let mode = 'cancel';
    runInNewContext(passkeyScript, {
        document, window: { PublicKeyCredential: function () {} }, URLSearchParams,
        navigator: {
            credentials: {
                async get() {
                    if (mode === 'cancel') throw Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
                    throw new Error('boom');
                }
            }
        },
        async fetch() {
            return Response.json({ publicKey: { challenge: 'AAAA', allowCredentials: [] } });
        },
        atob: s => Buffer.from(s, 'base64').toString('binary'),
        btoa: s => Buffer.from(s, 'binary').toString('base64')
    });

    await pkBtn.handlers.click[0]({ preventDefault() {} });
    assert.equal(msgBox.hidden, false);
    assert.equal(msgBox.dataset.tone, 'info');
    assert.equal(msgBox.getAttribute('role'), 'status');
    assert.equal(msgIcon.innerHTML, ICONS['info']);
    assert.equal(msgBox.focused, true);

    mode = 'fail';
    await pkBtn.handlers.click[0]({ preventDefault() {} });
    assert.equal(msgBox.dataset.tone, 'danger');
    assert.equal(msgBox.getAttribute('role'), 'alert');
    assert.equal(msgIcon.innerHTML, ICONS['circle-alert']);
});

// ============================================================================
// Bucket 2.4: Wide app logos never squeezed into 36px square tile (app-list.mjs)
// ============================================================================

test('app-list only uses square mark (or realm mark for matching name) and never falls back to wide logo_light/logo_dark', async t => {
    const w = await world(t), db = w.env.DB.db;
    const wideLight = 'b'.repeat(64), wideDark = 'c'.repeat(64), squareMark = 'a'.repeat(64);
    db.prepare(`UPDATE clients SET redirect_uris='["https://app.example/callback"]',initiate_login_uri='https://app.example/start',listed=1,branding=? WHERE id='app'`)
        .run(JSON.stringify({ name: 'WideLogoApp', logo_light: wideLight, logo_dark: wideDark }));
    db.prepare(`INSERT INTO clients(id,realm_id,redirect_uris,initiate_login_uri,listed,branding) VALUES('square','default','["https://sq.example/callback"]','https://sq.example/start',1,?)`)
        .run(JSON.stringify({ name: 'SquareApp', mark: squareMark, logo_light: wideLight }));

    const listed = await listedApps(w.env);
    const wide = listed.find(a => a.id === 'app');
    const square = listed.find(a => a.id === 'square');
    assert.equal(wide.mark, null);
    assert.equal(wide.initial, 'W');
    assert.equal(square.mark, squareMark);

    // Check rendered HTML on /login: WideLogoApp uses letter initial, SquareApp uses square mark img
    const html = await (await w.call('/login', { headers: htmlHeaders })).text();
    assert.doesNotMatch(html, new RegExp(wideLight));
    assert.doesNotMatch(html, new RegExp(wideDark));
    assert.match(html, new RegExp(`/assets/brand/${squareMark}`));

    // Also verify yourApps
    db.prepare("INSERT INTO users(id,realm_id,email,email_verified,status,created) VALUES('u-list','default','u@example.com',1,'active',0)").run();
    db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES('u-list','app',0,'app'),('u-list','square',0,'app')").run();
    const mine = await yourApps(w.env, 'u-list');
    assert.equal(mine.find(a => a.id === 'app').mark, null);
    assert.equal(mine.find(a => a.id === 'square').mark, squareMark);
});

// ============================================================================
// Bucket 3.1: ownIdToken() public-only JWKS without unsealing private keys
// ============================================================================

test('ownIdToken verifies using publicJwks without reading sealed_jwk or unsealing private keys, and respects revocation', async t => {
    const w = await world(t);
    const first = await login(w, t);
    const { id_token } = await (await w.exchange(first.code)).json();
    const header = JSON.parse(Buffer.from(id_token.split('.')[0], 'base64url'));

    // Force a cache miss AND break SEALING_KEY to prove private keys are NEVER unsealed by ownIdToken
    forgetJwks(w.env);
    const originalSealingKey = w.env.SEALING_KEY;
    w.env.SEALING_KEY = '00'.repeat(32);

    const queries = [];
    const origPrepare = w.env.DB.prepare;
    w.env.DB.prepare = (sql, ...rest) => {
        queries.push(sql);
        return origPrepare.call(w.env.DB, sql, ...rest);
    };
    try {
        const claims = await ownIdToken(w.env, id_token);
        assert.ok(claims.sub);
        assert.ok(queries.every(sql => !sql.includes('sealed_jwk')), 'never queries sealed_jwk');
        assert.equal(w.env.DB.db.prepare("SELECT count(*) AS n FROM audit WHERE event='oidc_key_unreadable'").get().n, 0);
    } finally {
        w.env.DB.prepare = origPrepare;
        w.env.SEALING_KEY = originalSealingKey;
    }

    // Negative: tampered signature refused
    const parts = id_token.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
    await assert.rejects(() => ownIdToken(w.env, tampered), err => err.status === 400 && err.code === 'invalid_request');

    // Revocation clears publicJwks memo immediately
    await revokeKeyNow(w.env, 'admin', header.kid);
    await assert.rejects(() => ownIdToken(w.env, id_token), err => err.status === 400 && err.code === 'invalid_request');
});

// ============================================================================
// Bucket 3.2: Cap GitHub profile response size (/user and /user/emails)
// ============================================================================

test('githubProfile caps /user and /user/emails response sizes and cancels oversized streams', async t => {
    const env = { ISSUER: 'https://id.example.com', GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'sec' };

    // Oversized /user stream cancelled
    let userCancelled = false;
    t.mock.method(globalThis, 'fetch', async url => {
        if (url.includes('access_token')) return Response.json({ access_token: 'gho_test' });
        return new Response(new ReadableStream({
            pull(controller) { controller.enqueue(new Uint8Array(40000)); },
            cancel() { userCancelled = true; }
        }), { status: 200 });
    });
    await assert.rejects(() => githubProfile(env, 'code', 'v'.repeat(43)), err => err.status === 502 && err.code === 'github_unavailable');
    assert.equal(userCancelled, true);

    // Oversized /user/emails stream cancelled
    let emailsCancelled = false;
    t.mock.method(globalThis, 'fetch', async url => {
        if (url.includes('access_token')) return Response.json({ access_token: 'gho_test' });
        if (url.endsWith('/user')) return Response.json({ id: 42, login: 'octo' });
        return new Response(new ReadableStream({
            pull(controller) { controller.enqueue(new Uint8Array(40000)); },
            cancel() { emailsCancelled = true; }
        }), { status: 200 });
    });
    await assert.rejects(() => githubProfile(env, 'code', 'v'.repeat(43)), err => err.status === 502 && err.code === 'github_unavailable');
    assert.equal(emailsCancelled, true);

    // Oversized Content-Length header fast-fails and cancels body before reading
    let headerCancelled = false, pulled = false;
    t.mock.method(globalThis, 'fetch', async url => {
        if (url.includes('access_token')) return Response.json({ access_token: 'gho_test' });
        return new Response(new ReadableStream({
            pull() { pulled = true; },
            cancel() { headerCancelled = true; }
        }, { highWaterMark: 0 }), { status: 200, headers: { 'content-length': String(1024 * 1024) } });
    });
    await assert.rejects(() => githubProfile(env, 'code', 'v'.repeat(43)), err => err.status === 502 && err.code === 'github_unavailable');
    assert.equal(headerCancelled, true);
    assert.equal(pulled, false);
});

// ============================================================================
// Bucket 3.3: Flush outbox immediately on claimMailbox (including sendBatch queue)
// ============================================================================

test('verifyMagic claimMailbox immediately flushes outbox via ctx.waitUntil for sendBatch and send queues', async t => {
    const w = await world(t, 'open');
    const db = w.env.DB.db;
    turnstile(t);
    const batches = [];
    w.env.LOGOUT_QUEUE = { async sendBatch(items) { batches.push(...items.map(i => i.body)); } };

    // Seed an unverified user with a live app_session
    db.prepare("INSERT INTO users(id,realm_id,email,email_verified,status,created) VALUES('u-unv','default','claim@example.com',0,'active',0)").run();
    db.prepare("INSERT INTO app_sessions(client_id,user_id,sid,created) VALUES('app','u-unv','sid-1',?)").run(Date.now());

    const flow = await begin(w);
    assert.equal((await w.post('/v1/auth/magic/request', { email: 'claim@example.com', request_id: flow.request_id, turnstile: crypto.randomUUID() }, flow.cookie)).status, 200);
    await w.drain();
    const token = new URLSearchParams(new URL(w.mails.at(-1).text.match(/https:\/\/\S+/)[0]).hash.slice(1)).get('token');
    const verified = await w.post('/v1/auth/magic/verify', { token, browser_response: true }, flow.cookie);
    assert.equal(verified.status, 200, await verified.clone().text());
    await w.drain();

    assert.equal(db.prepare("SELECT email_verified FROM users WHERE id='u-unv'").get().email_verified, 1);
    assert.ok(batches.some(m => m.type === 'human_logout'), 'back-channel logout dispatched immediately via sendBatch');
    const outboxRow = db.prepare("SELECT queued_at FROM logout_outbox WHERE user_id='u-unv'").get();
    assert.ok(outboxRow?.queued_at > 0, 'outbox row marked queued immediately');
});

// ============================================================================
// Bucket 3.4: WebAuthn >64-byte imported user.id
// ============================================================================

test('WebAuthn hashes >64-byte imported user.id to 32-byte userHandle while preserving exact imported sub', async t => {
    const w = await world(t, 'open');
    const db = w.env.DB.db;
    db.exec(`UPDATE clients SET sign_in_methods='["email","passkey"]' WHERE id='app'`);

    const longId = 'imported-principal-' + 'a'.repeat(81); // 100 bytes
    assert.equal(new TextEncoder().encode(longId).byteLength, 100);
    db.prepare("INSERT INTO users(id,realm_id,email,email_verified,status,created) VALUES(?,'default','long@example.com',1,'active',0)").run(longId);

    const { flow, cookie } = await login(w, t, 'long@example.com');
    const jar = jarOf(flow.cookie, cookie);
    const device = await authenticator();

    const optRes = await w.post('/account/passkeys/options', {}, jar, { 'x-csrf-token': csrfOf(jar) });
    assert.equal(optRes.status, 200, await optRes.clone().text());
    const { publicKey } = await optRes.json();

    // publicKey.user.id must be <= 64 bytes (exact 32-byte SHA-256 digest of longId)
    const handleBytes = Buffer.from(publicKey.user.id, 'base64url');
    assert.equal(handleBytes.byteLength, 32);
    const expectedDigest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(longId)));
    assert.deepEqual(handleBytes, expectedDigest);

    // Register passkey
    const regRes = await w.post('/account/passkeys/register', { name: 'Long ID Key', ...await device.create(publicKey) }, jar, { 'x-csrf-token': csrfOf(jar) });
    assert.equal(regRes.status, 200, await regRes.clone().text());
    assert.equal(db.prepare('SELECT user_id FROM webauthn_credentials').get().user_id, longId);

    // Negative: assertion with raw 100-byte userHandle is rejected as Passkey user mismatch
    db.exec('DELETE FROM sessions');
    const badFlow = await begin(w);
    const badOpt = (await (await w.post('/v1/auth/passkey/options', { request_id: badFlow.request_id }, badFlow.cookie)).json()).publicKey;
    const badAssertion = await device.get(badOpt);
    const mismatched = await w.post('/v1/auth/passkey/verify', { ...badAssertion, userHandle: Buffer.from(longId).toString('base64url') }, badFlow.cookie);
    assert.equal(mismatched.status, 400);
    assert.match((await mismatched.json()).error_description, /mismatch/i);

    // Positive: passwordless sign-in succeeds and returns exact 100-byte imported user.id as OIDC sub
    const goodFlow = await begin(w);
    const goodOpt = (await (await w.post('/v1/auth/passkey/options', { request_id: goodFlow.request_id }, goodFlow.cookie)).json()).publicKey;
    const signed = await w.post('/v1/auth/passkey/verify', { request_id: goodFlow.request_id, ...await device.get(goodOpt) }, goodFlow.cookie);
    assert.equal(signed.status, 200, await signed.clone().text());
    const code = new URL((await signed.json()).redirect).searchParams.get('code');
    const { id_token } = await (await w.exchange(code)).json();
    const claims = JSON.parse(Buffer.from(id_token.split('.')[1], 'base64url'));
    assert.equal(claims.sub, longId);
});

// ============================================================================
// Bucket 3.5: POST /admin/api/clients/:id/delete-draft
// ============================================================================

test('POST /admin/api/clients/:id/delete-draft deletes atomically with audit and enforces auth, CSRF, Origin, realm, and 404 boundaries', async t => {
    const w = await world(t), db = w.env.DB.db;
    turnstile(t);
    const admin = await adminLogin(w);

    const draftPayload = {
        id: 'draft-del',
        branding: { name: 'Draft To Delete' },
        redirect_uris: ['https://draft.example.com/callback'],
        sign_in_methods: ['email']
    };
    assert.equal((await admin.post('clients/editor/drafts', draftPayload)).status, 200);

    // Foreign realm draft cannot be deleted
    db.prepare("INSERT INTO realms(id,issuer,display_name,config,created) VALUES('foreign','https://foreign.example.com','Foreign','{}',0)").run();
    db.prepare("INSERT INTO client_drafts(id,realm_id,configuration) VALUES('foreign-draft','foreign',?)").run(JSON.stringify(draftPayload));
    assert.equal((await admin.post('clients/foreign-draft/delete-draft', {})).status, 404);
    assert.equal(db.prepare("SELECT count(*) AS n FROM client_drafts WHERE id='foreign-draft'").get().n, 1);

    // Active (non-draft) client cannot be deleted via delete-draft
    assert.equal((await admin.post('clients/app/delete-draft', {})).status, 404);
    assert.equal(db.prepare("SELECT count(*) AS n FROM clients WHERE id='app'").get().n, 1);

    // Missing auth, missing CSRF, wrong Origin rejected
    assert.equal((await w.call('/admin/api/clients/draft-del/delete-draft', {
        method: 'POST', headers: { origin: w.env.ISSUER, 'content-type': 'application/json' }, body: '{}'
    })).status, 401);
    assert.equal((await w.call('/admin/api/clients/draft-del/delete-draft', {
        method: 'POST', headers: { cookie: admin.cookie, origin: w.env.ISSUER, 'content-type': 'application/json' }, body: '{}'
    })).status, 403);
    assert.equal((await w.call('/admin/api/clients/draft-del/delete-draft', {
        method: 'POST', headers: { cookie: admin.cookie, origin: 'https://evil.example', 'x-csrf-token': admin.csrf, 'content-type': 'application/json' }, body: '{}'
    })).status, 403);

    // Stale admin session rejected
    db.exec('UPDATE sessions SET admin_until=0');
    assert.equal((await admin.post('clients/draft-del/delete-draft', {})).status, 403);
    db.prepare('UPDATE sessions SET admin_until=?').run(Date.now() + 600000);

    // Concurrent double-delete: exactly one 200 and one 404, exactly one audit row
    const [r1, r2] = await Promise.all([
        admin.post('clients/draft-del/delete-draft', {}),
        admin.post('clients/draft-del/delete-draft', {})
    ]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 404]);
    const winner = r1.status === 200 ? r1 : r2;
    assert.deepEqual(await winner.json(), { id: 'draft-del', deleted: true });
    assert.equal(db.prepare("SELECT count(*) AS n FROM client_drafts WHERE id='draft-del'").get().n, 0);

    // Audit entry recorded and readable via admin audit API
    const auditRes = await admin.get('audit?event=admin_client_draft_delete');
    assert.equal(auditRes.status, 200);
    const { audit } = await auditRes.json();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].event, 'admin_client_draft_delete');
    assert.equal(audit[0].target, 'draft-del');

    // Deleting missing draft returns 404 and adds no extra audit row
    assert.equal((await admin.post('clients/does-not-exist/delete-draft', {})).status, 404);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit WHERE event='admin_client_draft_delete'").get().n, 1);
});

// ============================================================================
// Bucket 3.6: Preserve /admin/login?next= everywhere + open-redirect negative tests
// ============================================================================

test('/admin/login?next= is preserved through login, check-email, email link, confirmation script, and MFA, while blocking open redirects', async t => {
    const w = await world(t), db = w.env.DB.db;
    turnstile(t);
    const dest = '/admin/clients/app?tab=security';
    const encoded = encodeURIComponent(dest);

    // Negative open-redirect & path-traversal checks
    for (const bad of ['https://evil.example', '//evil.example', '/account', '/admin/../account', '/admin//evil.example', 'javascript:alert(1)', '/admin?x=<script>']) {
        assert.equal(safeAdminNext(bad), '/admin', `safeAdminNext rejects ${bad}`);
    }
    assert.equal(safeAdminNext(dest), dest);
    for (const bad of ['https://evil.example', '//evil.example', '/admin/../evil', '/account//evil']) {
        assert.equal(safeNext(bad), '/account', `safeNext rejects ${bad}`);
    }

    // 1. Unauthenticated GET /admin/clients/app?tab=security and non-SPA /admin/branding/preview?client=app both preserve ?next=
    const gate = await w.call(dest, { headers: htmlHeaders });
    assert.equal(gate.status, 303);
    assert.equal(new URL(gate.headers.get('location'), w.env.ISSUER).href, `${w.env.ISSUER}/admin/login?next=${encoded}`);
    const docGate = await w.call('/admin/branding/preview?client=app', { headers: htmlHeaders });
    assert.equal(docGate.status, 303);
    assert.equal(docGate.headers.get('location'), `${w.env.ISSUER}/admin/login?next=${encodeURIComponent('/admin/branding/preview?client=app')}`);

    // 2. GET /admin/login?next=... carries hidden next input and retry href
    const loginPageRes = await w.call(`/admin/login?next=${encoded}`, { headers: htmlHeaders });
    const browser = cookieJar(loginPageRes);
    const loginHtml = await loginPageRes.text();
    assert.match(loginHtml, /<input type="hidden" name="next" value="\/admin\/clients\/app\?tab=security">/);
    assert.match(loginHtml, new RegExp(`data-retry-href="/admin/login\\?next=${encoded}"`));

    // Negative: GET /admin/login?next=https://evil.example omits unsafe next
    const evilLoginHtml = await (await w.call('/admin/login?next=https://evil.example', { headers: htmlHeaders })).text();
    assert.doesNotMatch(evilLoginHtml, /evil\.example/);
    assert.doesNotMatch(evilLoginHtml, /name="next"/);

    // 3. POST /admin/login inline error preserves next
    const badPost = await formPost(w, '/admin/login', { email: 'bad', next: dest }, browser);
    assert.equal(badPost.status, 400);
    assert.match(await badPost.text(), /<input type="hidden" name="next" value="\/admin\/clients\/app\?tab=security">/);

    // 4. Valid POST /admin/login redirects to /admin/check-email?next=...
    const sent = await formPost(w, '/admin/login', { email: 'admin@example.com', next: dest, 'cf-turnstile-response': crypto.randomUUID() }, browser);
    assert.equal(sent.status, 303);
    assert.equal(sent.headers.get('location'), `/admin/check-email?next=${encoded}`);

    // 5. GET /admin/check-email?next=... preserves next on "Use a different email" link
    const checkHtml = await (await w.call(sent.headers.get('location'), { headers: { ...htmlHeaders, cookie: jarOf(browser, cookieJar(sent)) } })).text();
    assert.match(checkHtml, new RegExp(`href="/admin/login\\?next=${encoded}"`));

    // 6. Emailed magic link preserves ?next=...
    await w.drain();
    assert.equal(w.mails.length, 1);
    const mailUrl = new URL(w.mails[0].text.match(/https:\/\/\S+/)[0]);
    assert.equal(mailUrl.pathname, '/admin/login');
    assert.equal(mailUrl.searchParams.get('next'), dest);
    const token = new URLSearchParams(mailUrl.hash.slice(1)).get('token');

    // 7. Client-side console-sign-in.js passes next to /v1/auth/magic/verify and navigates to dest (and blocks off-origin/non-admin redirect)
    const consoleScript = await (await w.call('/assets/console-sign-in.js')).text();
    async function runConsoleConfirm(search, serverRedirect) {
        const byId = new Map();
        const get = id => {
            if (!byId.has(id)) {
                const el = makeEl('div', { id, hidden: id === 'confirm' });
                el.firstElementChild = { textContent: '' };
                el.elements = { namedItem: () => makeEl('input', { id: 'email' }) };
                byId.set(id, el);
            }
            return byId.get(id);
        };
        const requests = [], navigations = [];
        runInNewContext(consoleScript, {
            document: { getElementById: get, documentElement: { lang: 'en' } },
            window: { addEventListener() {} },
            URL, URLSearchParams,
            location: { origin: w.env.ISSUER, hash: `#token=${'a'.repeat(43)}`, pathname: '/admin/login', search, assign: url => navigations.push(url) },
            history: { replaceState() {} },
            async fetch(url, opts) {
                requests.push({ url, body: JSON.parse(opts.body) });
                if (url.endsWith('/inspect')) return Response.json({ email: 'admin@example.com', app: 'Vibernt', purpose: 'sign_in', other_browser: false });
                return Response.json({ redirect: serverRedirect });
            }
        });
        await new Promise(resolve => setImmediate(resolve));
        await get('verify').handlers.click[0]();
        return { requests, navigations };
    }
    const okConfirm = await runConsoleConfirm(`?next=${encoded}`, `${w.env.ISSUER}${dest}`);
    assert.equal(okConfirm.requests[1].body.next, dest);
    assert.deepEqual(okConfirm.navigations, [dest]);
    const blockedConfirm = await runConsoleConfirm(`?next=${encoded}`, 'https://evil.example/admin');
    assert.deepEqual(blockedConfirm.navigations, ['/admin']);

    // 8. Server /v1/auth/magic/verify honours safe next and sanitizes unsafe next
    const verifyRes = await w.post('/v1/auth/magic/verify', { token, admin_console: true, browser_response: true, next: dest }, browser);
    assert.equal(verifyRes.status, 200);
    assert.equal((await verifyRes.json()).redirect, `${w.env.ISSUER}${dest}`);
    const session = cookieJar(verifyRes);

    // 9. Following dest without MFA sends admin to /account/mfa?next=... (preserving query string!)
    const enrolRedirect = await w.call(dest, { headers: { ...htmlHeaders, cookie: session } });
    assert.equal(enrolRedirect.status, 303);
    assert.equal(new URL(enrolRedirect.headers.get('location'), w.env.ISSUER).href, `${w.env.ISSUER}/account/mfa?next=${encoded}`);

    // Enrol TOTP, then expire MFA so /mfa step runs with next preserved
    const csrf = csrfOf(session);
    const { secret } = await enrolMfa(w, session, csrf);
    db.exec('UPDATE sessions SET mfa_at=0');
    const mfaRedirect = await w.call(dest, { headers: { ...htmlHeaders, cookie: session } });
    assert.equal(mfaRedirect.status, 303);
    assert.equal(new URL(mfaRedirect.headers.get('location'), w.env.ISSUER).href, `${w.env.ISSUER}/mfa?next=${encoded}`);
    const docMfaRedirect = await w.call('/admin/branding/preview?client=app', { headers: { ...htmlHeaders, cookie: session } });
    assert.equal(docMfaRedirect.status, 303);
    assert.equal(docMfaRedirect.headers.get('location'), `${w.env.ISSUER}/mfa?next=${encodeURIComponent('/admin/branding/preview?client=app')}`);

    // Completing /mfa redirects straight to dest! (Use next step since currentStep() was consumed during enrolment.)
    const code = await totpAt(fromBase32(secret.replaceAll(' ', '')), currentStep() + 1);
    const mfaDone = await formPost(w, '/mfa', { csrf, next: dest, code }, session);
    assert.equal(mfaDone.status, 303);
    assert.equal(mfaDone.headers.get('location'), `${w.env.ISSUER}${dest}`);

    // Negative: server /v1/auth/magic/verify with unsafe next falls back to /admin
    const evilPost = await formPost(w, '/admin/login', { email: 'admin@example.com', next: 'https://evil.example', 'cf-turnstile-response': crypto.randomUUID() }, browser);
    assert.equal(evilPost.status, 303);
    assert.equal(evilPost.headers.get('location'), '/admin/check-email');
    await w.drain();
    const evilToken = new URLSearchParams(new URL(w.mails.at(-1).text.match(/https:\/\/\S+/)[0]).hash.slice(1)).get('token');
    const evilVerify = await w.post('/v1/auth/magic/verify', { token: evilToken, admin_console: true, browser_response: true, next: 'https://evil.example' }, browser);
    assert.equal(evilVerify.status, 200);
    assert.equal((await evilVerify.json()).redirect, `${w.env.ISSUER}/admin`);
});
