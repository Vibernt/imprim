import assert from 'node:assert/strict';
import test from 'node:test';
import { limiterFor } from '../apps/server/src/worker.mjs';
import { forgetRealms } from '../apps/server/src/realms/realm.mjs';
import { LANGUAGES, translate } from '../apps/server/src/i18n/index.mjs';
import { assertFireMarkup, enrolMfa } from './support/admin.mjs';
import { askForLink, get } from './support/email-links.mjs';
import { refused, requestPath, verify, verifyPath } from './support/signup.mjs';
import { begin, cookieJar, turnstile, world } from './support/world.mjs';

const html = { accept: 'text/html' };
const consolePath = '/admin/login';
const open = (w, path, cookie = '') => get(w, path, cookie, html);
const form = (w, path, body, cookie = '', headers = {}) => w.call(path, {
    method: 'POST', headers: { ...html, cookie, origin: w.env.ISSUER, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body)
});
function consoleLayout(markup) {
    assert.match(markup, /data-theme="dark" data-palette="graphite" data-type="geist"/);
    assert.match(markup, /class="fd-split" data-side="start"/);
    assert.match(markup, /class="fd-dotgrid" data-size="lg" data-tone="accent" data-fade="bottom"/);
    assert.match(markup, /aria-label="Imprim"/);
    assert.doesNotMatch(markup, /\/assets\/theme\.css|rel="icon"|Powered by|<script[^>]*src="\/fire\//);
    assertFireMarkup(markup.replace('class="cf-turnstile"', ''));
}

test('the console wears Imprim while a fully branded realm and its app keep their own screens', async t => {
    const w = await world(t), db = w.env.DB.db, mark = 'a'.repeat(64);
    db.prepare("UPDATE realms SET display_name='NoteLocker',config=json_set(config,'$.branding',json(?))").run(JSON.stringify({
        name: 'Realm brand', look: { palette: 'glacier', theme: 'light' }, mark, logo_light: mark,
        privacy_url: 'https://privacy.example.com', copy: { sign_in_heading: 'Realm copy', footer: 'Realm footer' }
    }));
    db.exec(`UPDATE clients SET branding='{"name":"NoteLocker","copy":{"sign_in_heading":"Sign in"}}',initiate_login_uri='https://app.example/start' WHERE id='app'`);
    const admin = await open(w, '/admin');
    assert.equal(admin.status, 303);
    assert.equal(new URL(admin.headers.get('location'), w.env.ISSUER).pathname, consolePath);
    const console = await (await open(w, consolePath)).text();
    consoleLayout(console);
    assert.match(console, /<h1 class="fd-h1 im-auth-title">Admin console<\/h1>/);
    assert.match(console, /class="cf-turnstile"/);
    assert.match(console, /<strong class="fd-h2">Realm brand<\/strong>/);
    assert.doesNotMatch(console, /Realm copy|Realm footer|privacy\.example/);
    assert.match(console, /href="\/login"/);
    const realm = await (await open(w, '/login')).text();
    assert.match(realm, /alt="Realm brand"/);
    assert.match(realm, /Choose an app/);
    assert.match(realm, /href="https:\/\/app\.example\/start"/);
    assert.match(realm, /href="\/admin\/login"/);
    assert.doesNotMatch(realm, /<form|cf-turnstile|<script[^>]*src="\/assets\/.*sign-in/);
    const flow = await begin(w);
    const app = await (await open(w, '/login?request_id=' + flow.request_id, flow.cookie)).text();
    assert.match(app, /Sign in/);
    assert.match(app, /id="email-form"/);
    assert.match(app, /\/assets\/theme\.css\?client=app/);
    db.exec("UPDATE clients SET listed=0");
    const empty = await (await open(w, '/login?request_id=dead')).text();
    assert.match(empty, /Open the app you use and sign in from there/);
    assert.doesNotMatch(empty, /<form|fd-list-link/);
});

test('confirmation scripts use the admin console description only on the console, in each language', async t => {
    const w = await world(t);
    for (const locale of LANGUAGES) {
        const admin = translate(locale, 'You’re signing in to the {app} admin console as {email}.');
        const app = translate(locale, 'You’re signing in to {app} as {email}.');
        const script = async name => (await w.call(`/assets/${name}.js?lang=${locale}`)).text();
        const consoleScript = await script('console-sign-in');
        assert.ok(consoleScript.includes(JSON.stringify(admin)), locale);
        assert.ok(!consoleScript.includes(JSON.stringify(app)), locale);
        const appScript = await script('sign-in-any-browser');
        assert.ok(appScript.includes(JSON.stringify(app)), locale);
        assert.ok(!appScript.includes(JSON.stringify(admin)), locale);
    }
});

test('the console form shares the neutral roster, challenge, Origin and browser rules', async t => {
    const w = await world(t);
    turnstile(t);
    const cookie = cookieJar(await open(w, consolePath));
    const wrongOrigin = await form(w, consolePath, { email: 'admin@example.com' }, cookie, { origin: 'https://other.example' });
    assert.equal(wrongOrigin.status, 403);
    consoleLayout(await wrongOrigin.text());
    assert.equal(limiterFor('POST', consolePath), 'AUTH_LIMITER');
    assert.equal((await form(w, consolePath, { email: 'admin@example.com' })).status, 403);
    assert.equal((await form(w, consolePath, { email: 'admin@example.com' }, cookie)).status, 400);
    assert.equal(w.mails.length, 0);
    for (const email of ['person@example.com', 'admin@example.com']) {
        const body = { email, 'cf-turnstile-response': crypto.randomUUID() };
        const response = await form(w, consolePath, body, cookie);
        assert.equal(response.status, 303);
        assert.equal(response.headers.get('location'), '/admin/check-email');
        const checkEmail = await (await open(w, '/admin/check-email', cookieJar(response))).text();
        consoleLayout(checkEmail);
        assert.match(checkEmail, /a link is on its way/);
    }
    await w.drain();
    assert.deepEqual(w.mails.map(mail => mail.to), ['admin@example.com']);
    assert.equal(w.mails[0].subject, 'Sign in to the Vibernt admin console');
    assert.match(w.mails[0].html, /<h1[^>]*>Admin console<\/h1>/);
    assert.match(w.mails[0].text, /\/admin\/login#token=/);
});

test('standalone API delivery stays neutral and verification only grants an MFA-gated admin session', async t => {
    const w = await world(t), db = w.env.DB.db;
    turnstile(t);
    const browser = cookieJar(await open(w, consolePath));
    const stranger = await w.post(requestPath, { email: 'person@example.com', turnstile: crypto.randomUUID() }, browser);
    assert.equal(stranger.status, 200);
    assert.deepEqual(await stranger.json(), { accepted: true });
    await w.drain();
    assert.equal(w.mails.length, 0);
    const admin = await askForLink(w, { flow: { cookie: browser }, email: 'admin@example.com', turnstile: crypto.randomUUID() });
    assert.equal(admin.url.pathname, consolePath);
    consoleLayout(await (await open(w, admin.url.pathname, browser)).text());
    const foreign = cookieJar(await open(w, consolePath));
    const wrong = await verify(w, { ...admin, cookie: foreign }, { browser_response: true, admin_console: true });
    assert.equal(wrong.status, 401);
    assert.match((await wrong.json()).error_description, /belongs to another browser/);
    await refused(await w.post(verifyPath, { token: admin.token }, browser, { origin: 'https://other.example' }), 403, 'origin');
    const result = await verify(w, admin, { browser_response: true, admin_console: true });
    assert.equal((await result.json()).redirect, w.env.ISSUER + '/admin');
    const session = cookieJar(result);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit WHERE event='admin_sign_in'").get().n, 1);
    await refused(await verify(w, admin), 401, 'invalid_grant');
    const adminHome = await open(w, '/admin', session);
    assert.equal(new URL(adminHome.headers.get('location'), w.env.ISSUER).pathname, '/account/mfa');
    consoleLayout(await (await open(w, '/account/mfa?next=%2Fadmin', session)).text());
    const csrf = session.match(/__Host-vi_csrf=([^;]+)/)[1];
    await enrolMfa(w, session, csrf);
    db.exec('UPDATE sessions SET mfa_at=0');
    assert.equal(new URL((await open(w, '/admin', session)).headers.get('location'), w.env.ISSUER).pathname, '/mfa');
    const code = await (await open(w, '/mfa?next=%2Fadmin', session)).text();
    consoleLayout(code);
    assert.match(code, /data-fd-otp data-length="6"/);
    assert.match(code, /<script type="module" src="\/imprim\/forms\.js"><\/script>/);
    const missingCsrf = await form(w, '/mfa', { next: '/admin', code: '000000' }, session);
    assert.equal(missingCsrf.status, 403);
    consoleLayout(await missingCsrf.text());

    const customer = await askForLink(w, { turnstile: crypto.randomUUID() });
    assert.equal(customer.url.pathname, '/login');
    assert.doesNotMatch(customer.mail.text, /\/admin\/login/);
    await refused(await verify(w, customer, { browser_response: true, admin_console: true }), 401, 'invalid_grant');
    assert.equal((await verify(w, customer)).status, 303);
});

test('the unknown route is an HTML 404 with realm links or the original JSON 404', async t => {
    const w = await world(t);
    w.env.DB.db.exec("UPDATE clients SET initiate_login_uri='https://app.example/start' WHERE id='app'");
    const browser = await open(w, '/missing-route');
    assert.equal(browser.status, 404);
    const page = await browser.text();
    assert.match(page, />Page not found</);
    assert.match(page, /This page may have moved/);
    assert.match(page, /href="https:\/\/app\.example\/start"/);
    assert.doesNotMatch(page, /Sign-in stopped|Endpoint not found/);
    const api = await w.call('/missing-route', { headers: { accept: 'application/json, text/html;q=0' } });
    assert.equal(api.status, 404);
    assert.deepEqual(await api.json(), { error: 'not_found', error_description: 'Endpoint not found.' });
});

test('the console names the realm it manages with its mark, its dark logo or a dot initial', async t => {
    const w = await world(t), db = w.env.DB.db, [mark, light, dark] = ['a', 'b', 'c'].map(letter => letter.repeat(64));
    const shown = async branding => {
        db.prepare("UPDATE realms SET display_name='Fallback',config=json_set(config,'$.branding',json(?))").run(JSON.stringify(branding));
        forgetRealms(w.env);
        const markup = await (await open(w, consolePath)).text();
        consoleLayout(markup);
        assert.match(markup, /<span class="fd-mono-sm fd-muted">id\.<wbr>example\.<wbr>com<\/span>|<span class="fd-mono-sm fd-muted">id\.example\.com<\/span>/);
        return markup;
    };
    const marked = await shown({ name: 'Notes', mark, logo_light: light, logo_dark: dark });
    assert.match(marked, new RegExp(`im-console-mark" aria-hidden="true"><img src="/assets/brand/${mark}" alt="">`));
    assert.match(marked, /<strong class="fd-h2">Notes<\/strong>/);
    assert.doesNotMatch(marked, new RegExp(`${light}|${dark}`));
    assert.match(await shown({ name: 'Notes', logo_light: light, logo_dark: dark }), new RegExp(`<img class="im-console-logo" src="/assets/brand/${dark}" alt="Notes">`));
    // A light logo alone would vanish on the dark page.
    const dots = await shown({ name: 'Notes', logo_light: light });
    assert.doesNotMatch(dots, /\/assets\/brand\//);
    assert.match(dots, /im-console-mark" aria-hidden="true"><svg/);
    assert.match(await shown({}), /<strong class="fd-h2">Fallback<\/strong>/);
    assert.match(await shown({ name: '<b>Notes</b>' }).catch(error => String(error)), /&lt;b&gt;Notes/);
});
