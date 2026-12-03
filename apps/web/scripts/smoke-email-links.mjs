import assert from 'node:assert/strict';
import test from 'node:test';
import { appStart, configureEmailLinks } from '../../../tests/support/email-links.mjs';
import { assertHostedAlignment } from './hosted-alignment.mjs';
import { forgetRealms } from '../../server/src/realms/realm.mjs';
import { smokeServer } from './smoke-server.mjs';

const authorize = '/authorize?' + new URLSearchParams({ client_id: 'app', redirect_uri: 'https://app.example.com/callback',
    response_type: 'code', scope: 'openid email', state: 'old-state', nonce: 'old-nonce',
    code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' });

export function emailLinksSmoke(browser) {
    for (const width of [320, 390]) for (const colorScheme of ['light', 'dark']) test(`email link confirmation crosses browsers at ${width} px in ${colorScheme}`, async t => {
        const server = configureEmailLinks(await smokeServer(t));
        const open = async () => {
            const context = server.track(await browser.newContext({ viewport: { width, height: 900 }, colorScheme, locale: 'en-US' }));
            const page = await context.newPage(), errors = [];
            page.on('pageerror', error => errors.push(error.message));
            page.setDefaultTimeout(8000);
            t.after(() => assert.deepEqual(errors, []));
            return { context, page };
        };
        const asking = await open(), confirming = await open();
        const ask = async email => {
            await asking.page.goto(server.origin + authorize);
            await asking.page.getByLabel('Email', { exact: true }).fill(email);
            await asking.page.getByRole('button', { name: 'Email me a link' }).click();
            await asking.page.waitForURL(url => url.pathname === '/check-email');
            await asking.page.getByText('The link works once, for 15 minutes, in any browser.', { exact: false }).waitFor();
            await server.drain();
            const mail = server.mails.find(message => message.to === email);
            assert.ok(mail);
            const url = new URL(mail.text.match(/https:\/\/\S+#token=[\w-]+/)[0]);
            return server.origin + url.pathname + url.search + url.hash;
        };
        const email = 'cross-browser@example.com', link = await ask(email);
        const sessions = () => server.db.prepare('SELECT count(*) AS n FROM sessions').get().n;
        const before = sessions();
        const { page, context } = confirming;
        let resume;
        const inspection = new Promise(resolve => { resume = resolve; });
        await page.route('**/v1/auth/magic/inspect', async route => {
            await inspection;
            await route.continue();
        }, { times: 1 });
        try {
            await page.goto(link, { waitUntil: 'domcontentloaded' });
            await page.getByRole('heading', { name: 'Checking your link…' }).waitFor();
            assert.equal(await page.locator('#verify').isDisabled(), true);
            assert.equal(sessions(), before);
        } finally { resume(); }
        await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
        await page.getByText(`You’re signing in to Notes as ${email}.`, { exact: true }).waitFor();
        await assertHostedAlignment(page);
        await page.getByText('This browser will be signed in.', { exact: true }).waitFor();
        assert.equal(await page.locator('#verify').isEnabled(), true);
        assert.equal(new URL(page.url()).hash, '');
        assert.equal(await page.locator('script[src^="/fire/"]').count(), 0);
        assert.equal(await page.locator('[style]').count(), 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const background = await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor);
        assert.equal(background.match(/\d+/g).slice(0, 3).every(value => Number(value) < 128), colorScheme === 'dark', background);

        const target = new URL(appStart);
        target.searchParams.set('iss', server.env.ISSUER);
        await context.route(url => url.href === target.href, route => route.fulfill({ contentType: 'text/html', body: '<h1>App start</h1>' }));
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await page.waitForURL(target.href);
        await page.getByRole('heading', { name: 'App start' }).waitFor();
        assert.equal(sessions(), before + 1);
        assert.ok((await context.cookies(server.origin)).some(cookie => cookie.name === '__Host-vi_session'));
        assert.ok(!(await asking.context.cookies(server.origin)).some(cookie => cookie.name === '__Host-vi_session'));

        const dead = await ask('expired@example.com');
        server.db.exec('UPDATE magic_links SET expires_at=0');
        await page.goto(dead);
        await page.getByRole('heading', { name: 'This link no longer works' }).waitFor();
        await page.getByText('It has expired or was already used. Ask for a new one.').waitFor();
        const retry = page.getByRole('link', { name: 'Get a new link' });
        await retry.waitFor();
        assert.equal(await retry.getAttribute('href'), appStart);
        assert.equal(await page.locator('#verify').isVisible(), false);
        assert.equal(sessions(), before + 1);
        await server.drain();

        server.db.exec(`UPDATE realms SET config=json_set(config,'$.signup','open','$.workspaces','on');
            UPDATE clients SET signup_policy='invited',self_signup='on',workspaces='shared',
                product='notes',sign_in_methods='["email","password"]' WHERE id='app'`);
        forgetRealms(server.env);
        const sendForPurpose = async ({ address, button, description, heading, action }) => {
            await asking.page.getByRole('textbox', { name: 'Email', exact: true }).fill(address);
            let release;
            const held = new Promise(resolve => { release = resolve; });
            await asking.page.route('**/v1/auth/magic/request', async route => {
                await held;
                await route.continue();
            }, { times: 1 });
            try {
                await button.click();
                await asking.page.getByText('Sending…', { exact: true }).waitFor();
                assert.equal(await asking.page.locator('#email-form').getAttribute('aria-busy'), 'true');
            } finally { release(); }
            await asking.page.waitForURL(url => url.pathname === '/check-email');
            await asking.page.getByText(description, { exact: false }).waitFor();
            await server.drain();
            const mail = server.mails.find(message => message.to === address);
            assert.ok(mail);
            const link = new URL(mail.text.match(/https:\/\/\S+#token=[\w-]+/)[0]);
            await asking.page.goto(server.origin + link.pathname + link.search + link.hash);
            await asking.page.getByRole('heading', { name: heading, exact: true }).waitFor();
            await asking.page.getByRole('button', { name: action, exact: true }).waitFor();
            assert.equal(await asking.page.locator('#confirm-identity').textContent().then(text => text.includes(address)), true);
            assert.equal(await asking.page.locator('#confirm-browser').isVisible(), false);
            await assertHostedAlignment(asking.page);
        };
        await asking.page.goto(server.origin + authorize);
        await asking.page.getByRole('button', { name: 'Create an account' }).click();
        await sendForPurpose({ address: 'new-signup@example.com', button: asking.page.getByRole('button', { name: 'Email me a link', exact: true }),
            description: 'Open it to finish creating your account.', heading: 'Create an account', action: 'Create account' });

        server.db.exec("UPDATE clients SET signup_policy='open' WHERE id='app'");
        await asking.page.goto(server.origin + authorize);
        await sendForPurpose({ address: 'new-password@example.com', button: asking.page.getByRole('button', { name: 'Forgot password?', exact: true }),
            description: 'Open it to set your password.', heading: 'Set your password', action: 'Continue' });
    });
}
