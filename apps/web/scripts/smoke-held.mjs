import test from 'node:test';
import assert from 'node:assert/strict';
import { openAction, postsTo, undoHold } from './smoke-actions.mjs';

const endpoint = '/v1/account/devices';

function seedBrowsers(server, count) {
    const db = server.env.DB.db, user = db.prepare('SELECT * FROM users').get(), now = Date.now();
    const insert = db.prepare(`INSERT INTO trusted_devices(hash,user_id,client_id,name,created,last_used,expires_at)
        VALUES(?,?,'app',?,?,?,?)`);
    return Array.from({ length: count }, (_, index) => {
        const hash = String(index).repeat(64), name = 'Test browser ' + index;
        insert.run(hash, user.id, name, now, now, now + 60000);
        return { hash, name };
    });
}

const browserRow = (page, name) => page.getByRole('list', { name: 'Remembered browsers', exact: true })
    .getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
const forget = (row, name) => openAction(row, 'More actions for ' + name, 'Forget ' + name);

export function heldSmoke(open) {
    test('Fire eviction commits a held action once and leaves Undo final', async t => {
        const { page, server } = await open(t);
        const [undone, oldest, ...others] = seedBrowsers(server, 7);
        await page.goto(server.origin + '/account/sessions');
        const row = browser => browserRow(page, browser.name);
        const posts = postsTo(page, endpoint);
        const trigger = await forget(row(undone), undone.name);
        await undoHold(page, row(undone), trigger, posts);

        const result = await page.evaluate(pending => {
            // Queue all decisions in one turn so expiration cannot account for the first dismissal.
            for (const { hash } of pending) {
                const trigger = document.getElementById('im-more-browser-' + hash);
                trigger.click();
                document.getElementById(trigger.dataset.fdMenu).querySelector('[role="menuitem"]').click();
            }
            const title = [...document.querySelectorAll('.fd-toast[data-state="closing"] .fd-toast-title')];
            return title.map(element => element.textContent);
        }, [oldest, ...others]);
        assert.ok(result.includes('Forgetting ' + oldest.name));
        await row(oldest).waitFor({ state: 'detached' });
        assert.equal(posts[0].device, oldest.hash);
        assert.equal(posts.filter(post => post.device === oldest.hash).length, 1);
        assert.ok(posts.every(post => post.device !== undone.hash));
        assert.ok(server.env.DB.db.prepare('SELECT 1 FROM trusted_devices WHERE hash=?').get(undone.hash));

        // Let the remaining holds commit before browser and database teardown.
        await Promise.all(others.map(browser => row(browser).waitFor({ state: 'detached', timeout: 10_000 })));
    });

    test('a held browser removal reaches the server with keepalive when the page is left', async t => {
        const { page, server } = await open(t);
        const [{ hash, name }] = seedBrowsers(server, 1);
        const device = server.env.DB.db.prepare('SELECT 1 FROM trusted_devices WHERE hash=?');
        // Playwright does not report a request the old document sends while it unloads, so the page records it.
        await page.evaluate(() => {
            const fetch = window.fetch;
            window.fetch = (input, init = {}) => {
                if (init.method === 'POST') {
                    const sent = JSON.parse(sessionStorage.getItem('im-sent') ?? '[]');
                    sent.push({ url: new URL(String(input), location.href).pathname, keepalive: init.keepalive === true });
                    sessionStorage.setItem('im-sent', JSON.stringify(sent));
                }
                return fetch(input, init);
            };
        });
        const posts = postsTo(page, endpoint);
        await page.locator('.fd-sidebar').getByRole('link', { name: 'Sessions', exact: true }).click();
        await forget(browserRow(page, name), name);
        await page.locator('.fd-toast[data-front][data-held][data-state="open"]').getByRole('button', { name: 'Undo', exact: true }).waitFor();
        assert.equal(posts.length, 0, 'Nothing is sent while the action is held');
        assert.ok(device.get(hash));
        // Leave the page within the five-second hold so Fire commits it on pagehide.
        await page.goto(server.origin + '/account/apps');
        for (let tries = 0; device.get(hash) && tries < 50; tries++) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.equal(device.get(hash), undefined, 'The browser is forgotten on the server');
        const sent = JSON.parse(await page.evaluate(() => sessionStorage.getItem('im-sent')) ?? '[]');
        assert.deepEqual(sent.filter(request => request.url === endpoint), [{ url: endpoint, keepalive: true }]);
    });
}
