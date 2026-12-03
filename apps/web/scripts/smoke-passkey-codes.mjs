import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { challengeOf } from '../../server/src/lib/crypto.mjs';
import { authenticator } from '../../../tests/support/webauthn.mjs';
import { smokeServer } from './smoke-server.mjs';

// The server-rendered second-factor step during sign-in: a first passkey brings recovery codes, shown in Fire's
// fd-codes part with Copy all and Download until the person says they saved them, then the passkey's name.
export function passkeyCodesSmoke(browser) {
    test('a first passkey added during sign-in shows its recovery codes with Copy all and Download', async t => {
        const server = await smokeServer(t), db = server.env.DB.db;
        db.prepare("UPDATE clients SET mfa='required' WHERE id='app'").run();
        const redirect_uri = JSON.parse(db.prepare("SELECT redirect_uris FROM clients WHERE id='app'").get().redirect_uris)[0];
        const context = server.track(await browser.newContext({ viewport: { width: 375, height: 900 }, locale: 'en-US', colorScheme: 'dark', acceptDownloads: true }));
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.origin });
        await context.addCookies(server.cookies);
        // The test authenticator signs for the Worker's issuer, so the Worker verifies a real attestation; the browser's
        // own WebAuthn would sign for the loopback origin.
        const key = await authenticator({ rpId: new URL(server.env.ISSUER).hostname, origin: server.env.ISSUER });
        await context.exposeFunction('imprimTestCreate', options => key.create(options));
        await context.addInitScript(() => {
            const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
            const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0)).buffer;
            navigator.credentials.create = async ({ publicKey }) => {
                const made = await window.imprimTestCreate({ challenge: b64(publicKey.challenge), user: { id: b64(publicKey.user.id) } });
                return { response: { clientDataJSON: unb64(made.clientDataJSON), attestationObject: unb64(made.attestationObject) } };
            };
        });
        const page = await context.newPage(), errors = [];
        page.setDefaultTimeout(8000);
        page.on('pageerror', error => errors.push(error.message));
        page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
        const authorize = new URLSearchParams({ client_id: 'app', redirect_uri, response_type: 'code', scope: 'openid email',
            state: 'rp-state', nonce: 'rp-nonce', code_challenge_method: 'S256', code_challenge: await challengeOf(server.verifier) });
        await page.goto(server.origin + '/authorize?' + authorize);
        await page.waitForURL('**/account/mfa?request_id=*');
        await page.getByRole('heading', { name: 'Add a second step', level: 1 }).waitFor();
        const saved = page.getByRole('region', { name: 'Save recovery codes' });
        assert.equal(await saved.isVisible(), false);

        await page.getByRole('button', { name: 'Passkey' }).click();
        await saved.waitFor();
        assert.equal(await saved.evaluate(region => document.activeElement === region), true, 'focus moves to the codes');
        assert.equal(await page.getByRole('button', { name: 'Passkey' }).isVisible(), false);
        assert.equal(await page.getByRole('heading', { name: 'Add a second step' }).isVisible(), false);
        assert.equal(await page.locator('#passkey-rename').isVisible(), false, 'the name waits until the codes are saved');
        assert.equal(await page.locator('#message-box').isVisible(), false, 'success is not a danger notice');
        const codes = await saved.locator('.fd-codes-item code').allTextContents();
        assert.equal(codes.length, 10);
        for (const code of codes) assert.match(code, /^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
        assert.equal(db.prepare('SELECT count(*) n FROM recovery_codes WHERE used_at IS NULL').get().n, 10);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the codes fit a phone');

        const copy = saved.getByRole('button', { name: 'Copy all' });
        await copy.click();
        await saved.getByRole('status').getByText('Copied to clipboard', { exact: true }).waitFor({ state: 'attached' });
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), codes.join('\n'));
        const [download] = await Promise.all([page.waitForEvent('download'), saved.getByRole('button', { name: 'Download' }).click()]);
        assert.equal(download.suggestedFilename(), 'imprim-recovery-codes.txt');
        assert.equal(await readFile(await download.path(), 'utf8'), codes.join('\n') + '\n');
        await saved.getByText('Keep them in a password manager or somewhere offline. Anyone with a code can pass this step.', { exact: true }).waitFor();

        // The keyboard confirms; the codes leave the page and the name is next.
        await saved.getByRole('button', { name: 'I’ve saved these' }).focus();
        await page.keyboard.press('Enter');
        await saved.waitFor({ state: 'hidden' });
        assert.equal(await saved.locator('.fd-codes-item').count(), 0, 'the codes are gone from the page');
        const name = page.getByRole('textbox', { name: 'Passkey name' });
        assert.equal(await name.evaluate(input => document.activeElement === input), true);
        assert.equal(await name.inputValue(), 'Passkey');
        await name.fill('Desk passkey');
        await page.getByRole('button', { name: 'Save name' }).click();
        await page.getByRole('button', { name: 'Continue' }).waitFor();
        assert.equal(db.prepare('SELECT name FROM webauthn_credentials').get().name, 'Desk passkey');
        assert.equal(await page.getByRole('region', { name: 'Save recovery codes' }).count(), 0, 'codes are never shown again');
        assert.deepEqual(errors, []);
    });
}
