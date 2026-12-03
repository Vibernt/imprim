import assert from 'node:assert/strict';
import test from 'node:test';
import { appInitial } from '../apps/server/src/branding/app-identity.mjs';
import { dotMark, initialRows } from '../apps/server/src/pages/dots.mjs';
import { adminLogin, clientConfig } from './support/admin.mjs';
import { askForLink, emailLinkWorld, get, inspect } from './support/email-links.mjs';
import { login, turnstile, world } from './support/world.mjs';

function setBrand(w, name) {
    w.env.DB.db.prepare("UPDATE realms SET config=json_set(config,'$.branding.name',?)").run(name);
}

test('app, realm list, account directory and sign-in email use the same app initial', async t => {
    const w = await emailLinkWorld(t), db = w.db;
    setBrand(w, 'Vibernt (staging)');
    db.exec(`UPDATE clients SET branding='{"name":"Vibernt Touchstone"}' WHERE id='app';
        UPDATE clients SET branding='{"name":"Vibernt Facet"}',initiate_login_uri='https://app.example/facet' WHERE id='other'`);
    const env = { REALM: { branding: { name: 'Vibernt (staging)' } } };
    assert.equal(appInitial(env, 'Vibernt (staging)'), 'V');
    assert.equal(appInitial(env, 'Vibernt'), 'V');
    assert.equal(appInitial(env, 'ViberntFacet'), 'V');
    assert.equal(appInitial(env, 'vibernt Touchstone'), 'T');
    const plain = await (await get(w, '/login')).text();
    assert.match(plain, />T<\/span>\s*<div class="fd-list-body"><a[^>]*><div[^>]*>Vibernt Touchstone/);
    assert.match(plain, />F<\/span>\s*<div class="fd-list-body"><a[^>]*><div[^>]*>Vibernt Facet/);
    const flow = await askForLink(w);
    const app = await (await get(w, flow.url.pathname + flow.url.search, flow.cookie)).text();
    assert.ok(app.includes(`<span class="fd-brand-mark">${dotMark('T')}</span>`));
    const em = flow.mail.html.match(/aria-hidden="true" cellpadding="0" cellspacing="1" border="0"[^>]*>([\s\S]*?)<\/table>/)[1];
    const matrix = [...em.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
        [...row.matchAll(/class="im-dot(-off)?"/g)].map(([, off]) => off ? '0' : '1').join(''));
    assert.deepEqual(matrix, initialRows('T'));
    const { cookie } = await login(w, t, 'member@example.com');
    const { apps } = await (await get(w, '/v1/account/apps', cookie)).json();
    assert.deepEqual(apps.map(({ name, initial }) => ({ name, initial })), [{ name: 'Vibernt Touchstone', initial: 'T' }]);
});

test('unnamed apps agree across app pages, lists, email and inspection as the realm gains an app', async t => {
    const w = await emailLinkWorld(t), db = w.db;
    setBrand(w, 'Shared brand');
    db.exec("UPDATE clients SET branding='{\"name\":\"\"}' WHERE id='app'; DELETE FROM clients WHERE id='other'");
    for (const name of ['Shared brand', 'app']) {
        const plain = await (await get(w, '/login')).text();
        assert.ok(plain.includes(`class="fd-list-title">${name}</div>`));
        const flow = await askForLink(w);
        const app = await (await get(w, flow.url.pathname + flow.url.search, flow.cookie)).text();
        assert.ok(app.includes(`>${name}</span>`));
        assert.match(app, />Sign in<\/h1>/);
        assert.equal(flow.mail.subject, `Sign in to ${name}`);
        assert.equal((await (await inspect(w, flow.token, flow.cookie)).json()).app, name);
        if (name === 'Shared brand') db.exec("INSERT INTO clients(id,redirect_uris,listed) VALUES('second','[]',0)");
    }
});

test('only the matching app inherits the realm mark in the app list', async t => {
    const w = await emailLinkWorld(t), mark = 'a'.repeat(64), own = 'b'.repeat(64);
    w.db.prepare("UPDATE realms SET config=json_set(config,'$.branding',json(?))")
        .run(JSON.stringify({ name: 'Notes', mark }));
    w.db.exec(`UPDATE clients SET branding='{"name":"Tasks"}',initiate_login_uri='https://app.example/tasks' WHERE id='other'`);
    const row = async name => {
        const markup = await (await get(w, '/login')).text();
        return [...markup.matchAll(/<li class="fd-list-row">([\s\S]*?)<\/li>/g)].find(([, content]) => content.includes(`>${name}</div>`))[1];
    };
    assert.ok((await row('Notes')).includes(`/assets/brand/${mark}`));
    assert.match(await row('Tasks'), />T<\/span>/);
    w.db.prepare("UPDATE clients SET branding=? WHERE id='app'").run(JSON.stringify({ name: 'Notes', mark: own }));
    assert.ok((await row('Notes')).includes(`/assets/brand/${own}`));
    assert.ok(!(await row('Notes')).includes(`/assets/brand/${mark}`));
});

for (const mode of ['any_browser', 'same_browser']) test(`unusable app addresses are hidden in ${mode}`, async t => {
    const w = await emailLinkWorld(t, mode);
    w.db.prepare(`UPDATE clients SET initiate_login_uri=?,redirect_uris=json_insert(redirect_uris,'$[#]',?) WHERE id='app'`)
        .run(w.env.ISSUER + '/%61dmin/login/?next=/admin', w.env.ISSUER + '/callback');
    w.db.exec("UPDATE clients SET initiate_login_uri='https://unregistered.example/start' WHERE id='other'");
    const markup = await (await get(w, '/login')).text();
    assert.doesNotMatch(markup, /class="fd-list-link"|unregistered\.example/);
    assert.match(markup, /Open the app you use and sign in from there/);
});

test('the client editor refuses using either issuer sign-in page as an app start address', async t => {
    const w = await world(t);
    turnstile(t);
    const admin = await adminLogin(w);
    for (const path of ['/login', '/admin/login', '/%61dmin/login/']) {
        const response = await admin.post('clients', { ...clientConfig, redirect_uris: [w.env.ISSUER + '/callback'],
            initiate_login_uri: w.env.ISSUER + path });
        assert.equal(response.status, 400);
        assert.match((await response.json()).error_description, /sign-in pages are reserved/);
    }
    assert.equal(w.env.DB.db.prepare("SELECT 1 FROM clients WHERE id='notes'").get(), undefined);
});
