import assert from 'node:assert/strict';
import { cookieJar } from './world.mjs';
import { totpAt, fromBase32, currentStep } from '../../apps/server/src/auth/totp.mjs';
// Enrols an authenticator the way a person would (start, scan, confirm), which also satisfies this session's
// second factor. Returns a function that produces a current code for later challenges.
export async function enrolMfa(w, cookie, csrf) {
    const form = body => w.call('/account/mfa', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie }, body: new URLSearchParams({ csrf, ...body }) });
    const start = await (await form({ action: 'start' })).text();
    const secret = start.match(/<code class="fd-code" id="totp-secret">([A-Z2-7 ]+)<\/code>/)[1].replaceAll(' ', '');
    const factor = start.match(/name="factor_id" value="([^"]+)"/)[1];
    const code = async (offset = 0) => totpAt(fromBase32(secret), currentStep() + offset);
    const confirmed = await form({ action: 'confirm', factor_id: factor, name: 'Test phone', code: await code() });
    assert.equal(confirmed.status, 200, await confirmed.clone().text());
    const html = await confirmed.text();
    return { secret, code, html, recovery: [...html.matchAll(/<li class="fd-codes-item"><code>([A-Z2-7-]+)<\/code><\/li>/g)].map(m => m[1]) };
}
// Recovery codes are Fire's fd-codes part with Copy all and Download (Fire's forms.js, which the page loads), as in
// the account app; `count` codes, or an empty list that passkey.js fills.
export function assertRecoveryCodes(html, { id = 'recovery-codes', count = 10, level = 2 } = {}) {
    const part = html.match(new RegExp(`<section class="fd-codes" data-fd-codes data-filename="imprim-recovery-codes\\.txt" id="${id}" aria-labelledby="${id}-title">.*?</section>`, 's'));
    assert.ok(part, `fd-codes part #${id}`);
    const [codes] = part;
    assert.ok(codes.includes(`<h${level} class="fd-codes-title" id="${id}-title">Recovery codes</h${level}>`));
    assert.ok(codes.includes('<button class="fd-btn" type="button" data-variant="outline" data-size="sm" data-fd-codes-copy><span>Copy all</span></button>'));
    assert.ok(codes.includes('<button class="fd-btn" type="button" data-variant="outline" data-size="sm" data-fd-codes-download><span>Download</span></button>'));
    assert.equal([...codes.matchAll(/<li class="fd-codes-item"><code>[A-Z2-7-]+<\/code><\/li>/g)].length, count);
    if (!count) assert.ok(codes.includes('<ol class="fd-codes-list"></ol>'), 'an empty list holds no codes');
    assert.ok(codes.includes('<p class="fd-codes-note">Keep them in a password manager or somewhere offline. Anyone with a code can pass this step.</p>'));
    assert.ok(html.includes('<script type="module" src="/imprim/forms.js"></script>'), 'Fire forms.js gives the list Copy all and Download');
}
// Fire pages use Fire (fd-) and Imprim (im-) classes, with no inline styles.
export function assertFireMarkup(html) {
    assert.ok(!/\sstyle=/.test(html) && !/<style/.test(html), 'no inline styles');
    for (const [, list] of html.matchAll(/\sclass="([^"]*)"/g))
        for (const name of list.split(/\s+/).filter(Boolean)) assert.match(name, /^(fd|im)-[a-z0-9-]+$/, `class ${name}`);
}
export async function adminLogin(w) {
    const page = await w.call('/admin/login'), browser = cookieJar(page);
    const request = await w.post('/v1/auth/magic/request', { email: 'admin@example.com', turnstile: crypto.randomUUID() }, browser);
    assert.equal(request.status, 200, await request.clone().text()); await w.drain();
    const token = w.mails.at(-1).text.match(/#token=([A-Za-z0-9_-]+)/)[1];
    const response = await w.post('/v1/auth/magic/verify', { token }, browser);
    assert.equal(response.status, 303, await response.clone().text());
    const cookie = cookieJar(response), csrf = cookie.match(/__Host-vi_csrf=([^;]+)/)[1];
    const mfa = await enrolMfa(w, cookie, csrf);
    const post = (path, body = {}, headers = {}) => w.post('/admin/api/' + path, body, cookie, { 'x-csrf-token': csrf, ...headers });
    const get = path => w.call('/admin/api/' + path, { headers: { cookie } });
    return { cookie, csrf, post, get, mfa };
}
export const clientConfig = { id: 'notes', redirect_uris: ['https://notes.example/callback'], post_logout_uris: ['https://notes.example/bye'],
    backchannel_uri: 'https://notes.example/backchannel', branding: { name: 'Notes' } };
