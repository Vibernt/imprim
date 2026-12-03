import assert from 'node:assert/strict';
import test from 'node:test';
import { currentStep, fromBase32, totpAt } from '../../server/src/auth/totp.mjs';
import { forgetRealms } from '../../server/src/realms/realm.mjs';
import { assertHostedAlignment } from './hosted-alignment.mjs';
import { smokeServer } from './smoke-server.mjs';

const authorize = '/authorize?' + new URLSearchParams({
    client_id: 'app', redirect_uri: 'https://app.example/callback', response_type: 'code',
    scope: 'openid email', state: 'smoke', nonce: 'smoke', code_challenge: 's'.repeat(43), code_challenge_method: 'S256'
});

async function assertConsole(page, width) {
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    assert.equal(await page.locator('html').getAttribute('data-palette'), 'graphite');
    assert.equal(await page.locator('link[href*="theme.css"], link[rel="icon"], img[src^="/assets/brand/"]').count(), 0);
    assert.equal(await page.getByText('Realm footer').count(), 0);
    assert.equal(await page.locator('script[src^="/fire/"], [style]').count(), 0);
    assert.equal(await page.locator('.fd-split-main').isVisible(), width === 1440);
    assert.equal(await page.locator('[data-only="mobile"] .fd-dotgrid[data-fade="bottom"]').isVisible(), width !== 1440);
    assert.equal(await page.locator('.im-console').evaluate(el => getComputedStyle(el).getPropertyValue('--fd-texture').trim()), '1.6');
    await assertHostedAlignment(page);
    assert.equal(await page.getByRole('img', { name: 'Imprim', exact: true }).isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const surface = await page.evaluate(() => {
        const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
        // Convert CSS colors, including Fire's light-dark and color-mix results, to sRGB for WCAG contrast.
        const rgba = value => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = value;
            context.fillRect(0, 0, 1, 1);
            return [...context.getImageData(0, 0, 1, 1).data];
        };
        const luminance = color => color.slice(0, 3).map(value => {
            const channel = value / 255;
            return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
        }).reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
        const background = el => {
            for (let current = el; current; current = current.parentElement) {
                const color = rgba(getComputedStyle(current).backgroundColor);
                if (color[3] === 255) return color;
            }
            return [255, 255, 255, 255];
        };
        const contrast = selector => {
            const el = document.querySelector(selector);
            if (!el?.getClientRects().length) return null;
            const levels = [luminance(rgba(getComputedStyle(el).color)), luminance(background(el))].sort((a, b) => a - b);
            return (levels[1] + .05) / (levels[0] + .05);
        };
        return { dark: luminance(background(document.querySelector('.fd-panel'))) < .12,
            ratios: ['.fd-panel h1', '.fd-panel .fd-muted', '.fd-panel .fd-link', '.fd-split-main .fd-muted'].map(contrast) };
    });
    assert.equal(surface.dark, true);
    assert.ok(surface.ratios.every(ratio => ratio === null || ratio >= 4.5), JSON.stringify(surface.ratios));
}

export function signInSurfacesSmoke(browser) {
    for (const width of [1440, 320, 360, 390, 430]) for (const colorScheme of ['light', 'dark']) {
        test(`three sign-in levels and console MFA at ${width}px with system ${colorScheme}`, async t => {
            const server = await smokeServer(t);
            const db = server.env.DB.db;
            db.prepare("UPDATE realms SET display_name='NoteLocker',config=json_set(config,'$.branding',json(?))").run(JSON.stringify({
                name: 'NoteLocker', look: { palette: 'glacier', type: 'book' }, copy: { footer: 'Realm footer' },
                privacy_url: 'https://privacy.example.com', terms_url: 'https://terms.example.com',
                support_url: 'https://support.example.com', legal_name: 'Northwind Technologies Pvt. Ltd.'
            }));
            db.exec(`UPDATE clients SET branding='{"name":"NoteLocker","look":{"palette":"forest"}}',
                sign_in_methods='["email","google"]',initiate_login_uri='https://app.example/start' WHERE id='app'`);
            forgetRealms(server.env);

            const context = server.track(await browser.newContext({ viewport: { width, height: 900 }, colorScheme, locale: 'en-US' }));
            const pages = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
            const [admin, realm, app] = pages, failures = [];
            for (const page of pages) page.on('pageerror', error => failures.push(error.message));
            // One after another: pages opened at once in a new browser would each set its first browser cookie.
            for (const [page, path] of [[app, authorize], [realm, '/login'], [admin, '/admin']]) await page.goto(server.origin + path);

            assert.equal(new URL(admin.url()).pathname, '/admin/login');
            await admin.getByRole('heading', { name: 'Admin console', exact: true }).waitFor();
            await assertConsole(admin, width);
            for (const [page, palette] of [[realm, 'glacier'], [app, 'forest']]) {
                await page.getByRole('heading', { name: page === app ? 'Sign in' : 'Choose an app', exact: true }).waitFor();
                await assertHostedAlignment(page, { footer: true });
                assert.equal(await page.locator('html').getAttribute('data-palette'), palette);
                assert.equal(await page.locator('.fd-screen').isVisible(), true);
                assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            }
            assert.equal(await realm.locator('form').count(), 0);
            assert.equal(await realm.getByRole('link', { name: 'NoteLocker' }).getAttribute('href'), 'https://app.example/start');
            assert.equal(await app.getByLabel('Email', { exact: true }).isVisible(), true);
            const appEmail = app.getByRole('textbox', { name: 'Email', exact: true });
            await appEmail.fill('invalid@localhost');
            await app.getByRole('button', { name: 'Email me a link' }).click();
            await app.getByRole('alert').getByText('Enter a full email address, like you@example.com.').waitFor();
            assert.equal(await appEmail.evaluate(el => el === document.activeElement), true);
            await assertHostedAlignment(app, { footer: true });

            const firstRequest = await app.locator('#request').getAttribute('data-request-id');
            // Give Google's answer by hand: Playwright cannot answer a request in the middle of a redirect chain.
            const start = await context.request.get(server.origin + await app.getByRole('link', { name: 'Sign in with Google' }).getAttribute('href'), { maxRedirects: 0 });
            assert.equal(start.status(), 303, await start.text());
            const google = new URL(start.headers().location);
            assert.equal(google.origin, 'https://accounts.google.com');
            await app.goto(server.origin + '/login/google/callback?' + new URLSearchParams({ state: google.searchParams.get('state'), error: 'access_denied' }));
            await app.waitForURL(url => url.pathname === '/login' && url.searchParams.get('request_id') === firstRequest);
            const notice = app.getByRole('status').getByText('You cancelled Google sign-in. Try again or choose another way.');
            await notice.waitFor();
            assert.ok((await notice.boundingBox()).y < (await appEmail.boundingBox()).y);
            assert.equal(await app.locator('#request').getAttribute('data-request-id'), firstRequest);

            const limiter = server.env.AUTH_LIMITER;
            server.env.AUTH_LIMITER = { async limit() { return { success: false }; } };
            await appEmail.fill('person@example.com');
            await app.getByRole('button', { name: 'Email me a link' }).click();
            const error = app.getByRole('alert').filter({ hasText: 'Wait a few minutes, then try again.' });
            await error.waitFor();
            server.env.AUTH_LIMITER = limiter;
            assert.equal(await error.evaluate(el => el === document.activeElement), true);
            assert.ok((await error.boundingBox()).y < (await appEmail.boundingBox()).y);
            await assertHostedAlignment(app, { footer: true });

            assert.equal((await realm.goto(server.origin + '/missing')).status(), 404);
            await realm.getByRole('heading', { name: 'Page not found', exact: true }).waitFor();
            await assertHostedAlignment(realm, { footer: true });
            assert.equal((await realm.goto(server.origin + '/device?user_code=bad')).status(), 400);
            await realm.getByRole('alert').getByText('That code isn’t valid. Check it, or get a new one from your agent.').waitFor();
            assert.equal(await realm.getByRole('textbox', { name: 'Device code' }).evaluate(el => el === document.activeElement), true);
            await assertHostedAlignment(realm, { footer: true });

            const email = admin.getByLabel('Email', { exact: true });
            await admin.keyboard.press('Tab');
            assert.equal(await email.evaluate(el => el === document.activeElement), true);
            await email.fill('admin@example.com');
            await admin.keyboard.press('Tab');
            const submit = admin.getByRole('button', { name: 'Email me a link' });
            assert.equal(await submit.evaluate(el => el === document.activeElement), true);
            await admin.keyboard.press('Tab');
            const realmLink = admin.getByRole('link', { name: 'Go to sign-in' });
            assert.equal(await realmLink.evaluate(el => el === document.activeElement), true);
            await admin.keyboard.press('Shift+Tab');
            await admin.keyboard.press('Enter');
            await admin.waitForURL(url => url.pathname === '/admin/check-email');
            await assertConsole(admin, width);
            await server.drain();
            const mail = server.mails.find(message => message.to === 'admin@example.com');
            assert.equal(mail.subject, 'Sign in to the NoteLocker admin console');
            const link = new URL(mail.text.match(/https:\/\/\S+#token=[\w-]+/)[0]);
            await admin.goto(server.origin + link.pathname + link.hash);
            await assertConsole(admin, width);
            await admin.getByText('You’re signing in to the NoteLocker admin console as admin@example.com.', { exact: true }).waitFor();
            const confirm = admin.getByRole('button', { name: 'Sign in', exact: true });
            await admin.waitForFunction(() => document.activeElement?.id === 'verify');
            assert.equal(await confirm.evaluate(el => el === document.activeElement), true);
            assert.equal(new URL(admin.url()).hash, '');
            await admin.keyboard.press('Enter');
            await admin.waitForURL(url => url.pathname === '/account/mfa' && url.searchParams.get('next') === '/admin');
            await admin.getByRole('heading', { name: 'Add a second step', exact: true }).waitFor();
            await assertConsole(admin, width);
            await admin.getByRole('button', { name: 'Authenticator app', exact: true }).click();
            const setupKey = admin.locator('#totp-secret');
            await setupKey.waitFor();
            const secret = (await setupKey.textContent()).replaceAll(' ', '');
            const code = admin.getByRole('textbox').and(admin.locator('#code'));
            const unusedCode = await totpAt(fromBase32(secret), currentStep() + 10);
            await admin.locator('.fd-otp > input').nth(5).waitFor();
            await code.pressSequentially(unusedCode);
            await admin.getByRole('button', { name: 'Add authenticator app' }).click();
            await admin.locator('#code-error').waitFor();
            assert.equal((await setupKey.textContent()).replaceAll(' ', ''), secret);
            await assertConsole(admin, width);
            await admin.locator('.fd-otp > input').nth(5).waitFor();
            await code.pressSequentially(await totpAt(fromBase32(secret), currentStep()));
            await admin.getByRole('button', { name: 'Add authenticator app' }).click();
            await admin.getByRole('heading', { name: 'Save recovery codes' }).waitFor();
            await admin.getByRole('button', { name: 'I’ve saved these' }).click();
            await admin.waitForURL(url => url.pathname === '/admin');
            db.exec('UPDATE sessions SET mfa_at=0');
            await admin.goto(server.origin + '/admin');
            await admin.waitForURL(url => url.pathname === '/mfa');
            const digits = admin.getByRole('group', { name: 'Code', exact: true }).getByRole('textbox');
            await digits.nth(5).waitFor();
            assert.equal(await digits.count(), 6);
            await assertConsole(admin, width);
            assert.deepEqual(failures, []);
            await server.drain();
        });
    }
}
