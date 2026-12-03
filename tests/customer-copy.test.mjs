import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { AppError } from '../apps/server/src/lib/errors.mjs';
import { LANGUAGES, catalogues } from '../apps/server/src/i18n/index.mjs';
import { personMessage, personMessages } from '../apps/server/src/pages/person-messages.mjs';
import { consoleSignInScriptFor } from '../apps/server/src/pages/console-sign-in.mjs';
import { signInScriptFor } from '../apps/server/src/pages/sign-in.mjs';
import { workspaceAccessPage } from '../apps/server/src/pages/workspace-access.mjs';
import { workspaceJoinPage } from '../apps/server/src/pages/workspace-join.mjs';
import { enrollmentPage } from '../apps/server/src/account/mfa-enrollment-page.mjs';
import { passkeyScriptFor } from '../apps/server/src/webauthn/script.mjs';
import { mfaFailureKey, PASSWORD_FAILURE_LIMIT } from '../apps/server/src/auth/rate-limit.mjs';
import { adminLogin } from './support/admin.mjs';
import { configureEmailLinks, askForLink, inspect } from './support/email-links.mjs';
import { signupWorld } from './support/signup.mjs';
import { begin, cookieJar, world, turnstile } from './support/world.mjs';

const jargon = /\b(?:URI|client|token|claims|hosted domain|Turnstile|siteverify|configured|endpoint|parameter|state|secret|challenge|signing key|key set|exchange|redirect)\b/i;
const html = { accept: 'text/html' };
const display = { 'x-imprim-page': '1' };
const long = {
    app: 'AnExceptionallyLongAppNameThatMustNeverAppearInAHeading',
    email: 'exceptionally-long-address-that-must-not-appear@example.com',
    workspace: 'AnExceptionallyLongWorkspaceNameThatMustNeverAppearInAHeading'
};
const values = { ...long, provider: 'Google', support: 'Help', realm: 'Example realm' };

test('every shared refusal has complete plain copy in every language and each browser script compiles', () => {
    for (const locale of LANGUAGES) {
        const env = { I18N: { locale } };
        for (const [reason, ids] of Object.entries(personMessages)) {
            for (const id of ids.filter(Boolean)) {
                if (locale !== 'en') assert.ok(catalogues.get(locale)[id], `${locale} ${reason}: ${id}`);
            }
            const copy = personMessage(env, reason, values);
            assert.ok(copy.text, `${locale} ${reason}`);
            for (const text of Object.values(copy)) {
                assert.doesNotMatch(text, /\{\w+\}/, `${locale} ${reason}`);
                if (locale === 'en') assert.doesNotMatch(text, jargon, reason);
            }
        }
        for (const script of [signInScriptFor, consoleSignInScriptFor, passkeyScriptFor]) {
            const source = script(locale);
            assert.doesNotMatch(source, /\b(?:error\.message|error_description)\b/);
            assert.doesNotThrow(() => new Script(source));
        }
    }
});

test('hosted errors use the catalogue for unknown and known AppErrors and keep protocol diagnostics', async t => {
    const w = await world(t);
    const diagnostic = 'Private diagnostic: token from wrong endpoint';
    const limiter = w.env.API_LIMITER;
    w.env.API_LIMITER = { limit() { throw new AppError(400, 'unmapped_error', diagnostic); } };
    const refused = await w.call('/signed-out', { headers: html });
    assert.equal(refused.status, 400);
    const page = await refused.text();
    assert.match(page, /That didn’t work/);
    assert.doesNotMatch(page, /Private diagnostic/);
    w.env.API_LIMITER = limiter;

    const badApp = '/authorize?client_id=unknown';
    const json = await (await w.call(badApp)).json();
    assert.deepEqual(json, { error: 'invalid_client', error_description: 'Unknown client.' });
    const { request_id, cookie } = await begin(w);
    const badEmail = await w.post('/v1/auth/magic/request', { request_id, email: 'bad' }, cookie, display);
    assert.equal(badEmail.status, 400);
    const problem = await badEmail.json();
    assert.equal(problem.error, 'invalid_request');
    assert.equal(problem.problem.reason, 'email');
    assert.equal(problem.error_description, personMessage(w.env, 'email').text);

    const log = t.mock.method(console, 'info', () => {});
    const missing = await w.post('/v1/auth/magic/request', { request_id, email: 'p@example.com' }, cookie, display);
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).problem.reason, 'human_required');
    const entry = JSON.parse(log.mock.calls.at(-1).arguments[0]);
    assert.equal(entry.diagnostic, 'Complete the human check.');
    assert.doesNotMatch(JSON.stringify(entry), /@|request_id|\/v1\//);
});

test('hosted headings stay generic with long app, email and workspace names in all five languages', async t => {
    const w = await signupWorld(t);
    const branding = JSON.stringify({ name: long.app });
    w.db.prepare("UPDATE clients SET branding=? WHERE id='app'").run(branding);
    const client = w.db.prepare("SELECT * FROM clients WHERE id='app'").get();
    for (const locale of LANGUAGES) {
        const env = { ...w.env, I18N: { locale } }, pending = { client, row: { id: 'request', redirect_uri: 'https://app.example/callback' } };
        const flow = await begin(w, '', { ui_locales: locale });
        const headers = { ...html, 'accept-language': locale, cookie: flow.cookie };
        const account = await w.call('/account', { headers });
        const pages = [
            account,
            ...await Promise.all(['/login', '/admin/login', '/admin/check-email', '/error', '/signed-in', '/signed-out', '/device', '/missing',
                `/login?request_id=${flow.request_id}&view=signup`].map(path => w.call(path, { headers }))),
            await workspaceAccessPage(env, pending, long.email, 'csrf', [{ name: long.workspace, role: 'owner' }]),
            await workspaceJoinPage(env, pending, long.email, 'csrf', [{ name: long.workspace, workspace_id: 'team', appNames: [] }]),
            await enrollmentPage(env, { email: long.email }, { request_id: 'request', client, csrfToken: 'csrf' }, '/account/mfa'),
        ];
        for (const result of pages) {
            const source = await result.text();
            if (locale === 'en') {
                const words = source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<[^>]*>/g, ' ');
                assert.doesNotMatch(words, jargon);
            }
            const headings = [...source.matchAll(/<h1\b[^>]*>(.*?)<\/h1>/gs)];
            assert.ok(headings.length, `${locale} HTTP ${result.status}`);
            for (const [, title] of headings)
                for (const value of Object.values(long)) assert.ok(!title.includes(value), `${locale}: ${title}`);
        }
    }
});

test('cancelling Google keeps the original request and cannot spend its provider state twice', async t => {
    const w = await world(t), flow = await begin(w);
    const started = await w.call(`/v1/auth/google/start?request_id=${flow.request_id}`, { headers: { cookie: flow.cookie } });
    assert.equal(started.status, 303);
    const state = new URL(started.headers.get('location')).searchParams.get('state');
    const path = '/login/google/callback?' + new URLSearchParams({ state, error: 'access_denied' });
    const cookies = flow.cookie + '; ' + cookieJar(started);
    const view = cookie => w.call(path, { headers: { ...html, cookie } });
    const foreign = await view((await begin(w)).cookie + '; ' + cookieJar(started));
    assert.equal(foreign.status, 401);
    assert.doesNotMatch(await foreign.text(), /You cancelled Google sign-in|data-request-id/);
    const first = await view(cookies);
    assert.equal(first.status, 401);
    const source = await first.text();
    assert.ok(source.indexOf('You cancelled Google sign-in') < source.indexOf('id="email"'));
    assert.match(source, new RegExp(`data-request-id="${flow.request_id}"`));
    assert.match(source, /role="status"/);
    const reused = await view(cookies);
    assert.equal(reused.status, 401);
    assert.match(await reused.text(), /Your Google sign-in took too long or was already used/);
    assert.equal(w.env.DB.db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
});

test('5xx refusal renders with no database or limiter and keeps an in-scope retry', async t => {
    const w = await world(t), flow = await begin(w);
    const limiter = w.env.API_LIMITER;
    delete w.env.API_LIMITER;
    const path = `/login?request_id=${flow.request_id}`;
    const noLimiter = await w.call(path, { headers: { ...html, cookie: flow.cookie } });
    assert.equal(noLimiter.status, 503);
    const source = await noLimiter.text();
    assert.match(source, /Something went wrong/);
    assert.ok(source.includes(`href="${path}"`));
    assert.doesNotMatch(source, /API_LIMITER/);
    w.env.API_LIMITER = limiter;
    w.env.DB.prepare = () => { throw new Error('database down'); };
    const noDb = await w.call('/signed-out', { headers: html });
    assert.equal(noDb.status, 500);
    assert.match(await noDb.text(), /href="\/login"[^>]*><span>Try again/);
});

test('email purpose drives the display cookie and inspection while inspection grants nothing', async t => {
    const w = configureEmailLinks(await signupWorld(t), 'same_browser');
    const flow = await askForLink(w, { purpose: 'signup' });
    const page = await w.call(`/check-email?request_id=${flow.request_id}`, {
        headers: { cookie: flow.cookie + '; ' + flow.checkEmailCookie }
    });
    assert.match(await page.text(), /Open it to finish creating your account/);
    const metadata = await (await inspect(w, flow.token, flow.cookie)).json();
    assert.deepEqual(metadata, { email: 'person@example.com', app: 'Notes', purpose: 'signup', other_browser: false });
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM magic_links').get().n, 1);
    const badOrigin = await inspect(w, flow.token, flow.cookie, { origin: 'https://other.example', ...display });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).error, 'origin');
});

test('a locked second step leaves the code field disabled after CSRF is checked', async t => {
    const w = await world(t); turnstile(t);
    const admin = await adminLogin(w);
    const db = w.env.DB.db, user = db.prepare("SELECT id FROM users WHERE email='admin@example.com'").get();
    db.prepare('INSERT INTO rate_limits(key,count,expires_at) VALUES(?,?,?)')
        .run(mfaFailureKey(user.id), PASSWORD_FAILURE_LIMIT, Date.now() + 900000);
    const body = { csrf: admin.csrf, next: '/admin', code: '000000' };
    const submit = fields => w.call('/mfa', { method: 'POST',
        headers: { ...html, cookie: admin.cookie, origin: w.env.ISSUER, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields) });
    const response = await submit(body);
    assert.equal(response.status, 429);
    const source = await response.text();
    assert.match(source, /<h1 class="fd-h1 im-auth-title">Enter your code<\/h1>.*Too many attempts.*Wait fifteen minutes/s);
    assert.match(source, /<input[^>]+id="code"[^>]+type="text" disabled>/);
    assert.doesNotMatch(source, /Sign in again|data-fd-otp/);
    assert.equal((await submit({ ...body, csrf: 'wrong' })).status, 403);
});
