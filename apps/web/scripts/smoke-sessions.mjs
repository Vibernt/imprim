import test from 'node:test';
import assert from 'node:assert/strict';
import { issueSession } from '../../server/src/auth/session.mjs';
import { detailConfirmation, dismissRowConfirm, openAction, postsTo } from './smoke-actions.mjs';

const endpoint = '/v1/account/sessions';
const device = 'Firefox on Mac';
const signOut = row => openAction(row, 'More actions for ' + device, 'Sign out');

async function assertStacked(row) {
    const layout = await row.evaluate(element => ({
        display: getComputedStyle(element).display,
        captions: [...element.querySelectorAll(':scope > td[data-label]')].map(cell => [
            cell.dataset.label, getComputedStyle(cell, '::before').content,
        ]),
        actions: getComputedStyle(element.querySelector(':scope > td[data-actions]')).position,
    }));
    assert.deepEqual(layout, {
        display: 'grid',
        captions: ['Where', 'Last active', 'Ends'].map(label => [label, JSON.stringify(label)]),
        actions: 'absolute',
    });
}

async function rejectSignOut(page, row, confirmation, submit, posts, sid) {
    const message = 'This session could not be signed out. Try again.';
    const pattern = '**' + endpoint;
    const reject = route => route.request().method() === 'POST'
        ? route.fulfill({ status: 404, json: { error: 'not_found', error_description: message } })
        : route.continue();
    await page.route(pattern, reject);
    try {
        await signOut(row);
        await submit.click();
        const error = confirmation.getByRole('alert');
        await error.waitFor();
        assert.equal(await error.textContent(), message);
        assert.equal(await submit.evaluate(button => document.activeElement === button), true);
        assert.equal(await row.locator('[data-fd-menu]').count(), 1);
        assert.equal(await row.getByText('Signed out', { exact: true }).count(), 0);
        assert.deepEqual(posts, [{ sid }]);
    } finally {
        await page.unroute(pattern, reject);
    }
}

export function sessionsSmoke(open) {
    for (const width of [1280, 375]) for (const colorScheme of ['light', 'dark']) {
        test(`Sessions confirms device sign-out at ${width}px in ${colorScheme}`, async t => {
            const { page, server } = await open(t, { width, colorScheme, expectedNotFound: [endpoint] });
            const db = server.env.DB.db, user = db.prepare('SELECT * FROM users').get();
            const { session } = await issueSession(server.env, user, 'email');
            db.prepare('UPDATE sessions SET device=?,location=NULL WHERE sid=?').run(device, session.sid);
            const hasSession = db.prepare('SELECT 1 FROM sessions WHERE sid=?');

            await page.goto(server.origin + '/account/sessions');
            const table = page.getByRole('table', { name: 'Signed-in sessions', exact: true });
            const rows = table.locator('tbody > tr:not(.fd-table-detail)');
            const current = rows.filter({ hasText: 'This browser' });
            const other = rows.filter({ has: page.getByText(device, { exact: true }) });
            await other.waitFor();
            assert.equal(await rows.count(), 2);
            assert.equal(await current.locator('.fd-status').getAttribute('data-tone'), 'success');
            assert.equal(await current.locator('[data-fd-menu]').count(), 0);
            assert.equal(await other.locator('.fd-table-sub').textContent(), 'Signed in with an email link');
            assert.equal((await other.locator('td').nth(1).textContent()).trim(), '—');
            const expiry = new Date(session.expires_at).toISOString();
            assert.equal(await other.locator('time').getAttribute('datetime'), expiry);
            if (width === 375) await assertStacked(other);

            const confirmation = detailConfirmation(other);
            const posts = postsTo(page, endpoint);
            const trigger = await signOut(other);
            const submit = confirmation.getByRole('button', { name: 'Sign out device', exact: true });
            await confirmation.getByText(`Sign out ${device}? You’ll need to sign in again to use your account there.`, { exact: true }).waitFor();
            assert.equal(await submit.getAttribute('data-variant'), 'danger');
            assert.equal(await submit.getAttribute('data-size'), 'sm');
            if (width === 375) {
                assert.equal(await confirmation.evaluate(question => getComputedStyle(question.closest('tr')).display), 'block');
                assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            }
            await dismissRowConfirm(page, confirmation, trigger, posts);
            assert.ok(hasSession.get(session.sid));

            await rejectSignOut(page, other, confirmation, submit, posts, session.sid);
            assert.ok(hasSession.get(session.sid));
            assert.equal(await other.locator('time').getAttribute('datetime'), expiry);
            await submit.click();
            await page.getByText('Session signed out', { exact: true }).waitFor();
            await other.getByText('Signed out', { exact: true }).waitFor();
            assert.equal(await other.locator('.fd-status').getAttribute('data-tone'), 'neutral');
            assert.equal(await other.locator('time, [data-fd-menu]').count(), 0);
            assert.equal(await rows.count(), 2);
            assert.equal(await confirmation.count(), 0);
            assert.equal(await table.evaluate(node => document.activeElement === node), true);
            assert.deepEqual(posts.slice(1), [{ sid: session.sid }]);
            assert.equal(hasSession.get(session.sid), undefined);

            await page.reload();
            await current.waitFor();
            assert.equal(await rows.count(), 1);
        });
    }

    test('Branding preview links put the new-tab icon and spoken note after the link text', async t => {
        const { page, server } = await open(t, { role: 'realm' });
        await page.goto(server.origin + '/admin/branding');
        for (const name of ['Open saved sign-in page', 'Open sample email']) {
            const link = page.getByRole('link', { name: `${name} (opens in a new tab)`, exact: true });
            await link.waitFor();
            assert.equal(await link.getAttribute('target'), '_blank');
            assert.equal(await link.getAttribute('rel'), 'noopener');
            const children = await link.evaluate(anchor => [...anchor.childNodes].flatMap(node => {
                if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) return [node.textContent.trim()];
                if (node instanceof SVGElement) return [node.dataset.icon];
                if (node instanceof HTMLElement && node.classList.contains('fd-sr-only')) return [node.textContent.trim()];
                return [];
            }));
            assert.deepEqual(children, [name, 'arrow-up-right', '(opens in a new tab)']);
        }
    });
}
