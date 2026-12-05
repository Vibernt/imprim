// Automated screen-hygiene and REST-path parity checks using Fire's app-shell/testing kit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkRestPathParity, checkScreenContracts } from 'fire-design/app-shell/testing';

const srcDir = new URL('../src', import.meta.url).pathname;
const screensDir = new URL('../src/screens', import.meta.url).pathname;

test('screens follow strict-CSP and lifecycle hygiene contracts', () => {
    const { violations, filesChecked } = checkScreenContracts({ rootDir: screensDir });
    assert.ok(filesChecked > 0);
    // `loading.ts` intentionally renders Fire's `fire-design/skeleton` template helper via Lit `unsafeHTML`.
    const unexpected = violations.filter(v => !(v.file === 'loading.ts' && v.rule === 'no-unsafe-html'));
    assert.deepEqual(unexpected, []);
});

test('SPA /admin/api/ and /v1/ endpoint literals match Imprim Worker routes', () => {
    const adminParity = checkRestPathParity({
        rootDir: srcDir,
        prefix: '/admin/api/',
        validPaths: [
            '/admin/api/clients',
            '/admin/api/services',
            '/admin/api/users',
            '/admin/api/audit',
            '/admin/api/signups',
            '/admin/api/signups/summary',
            '/admin/api/workspaces',
            '/admin/api/branding',
            '/admin/api/branding/assets',
            '/admin/api/settings',
            '/admin/api/keys',
            '/admin/api/realms',
        ],
    });
    assert.equal(adminParity.ok, true, `Unknown /admin/api/ paths: ${JSON.stringify(adminParity.unknown)}`);

    const workerSrc = readFileSync(new URL('../../server/src/worker.mjs', import.meta.url), 'utf8');
    const v1Routes = [...new Set([...workerSrc.matchAll(/(?:GET|POST|PUT|PATCH|DELETE)\s+(\/v1\/[^'"`\s?]+)/g)].map(m => m[1]))];
    const v1Parity = checkRestPathParity({
        rootDir: srcDir,
        prefix: '/v1/',
        // Template-literal prefixes (`/v1/i18n/${locale}.json`, `/v1/account/${path}`) are matched as base prefixes.
        validPaths: [...v1Routes, '/v1/i18n', '/v1/account'],
    });
    assert.equal(v1Parity.ok, true, `Unknown /v1/ paths: ${JSON.stringify(v1Parity.unknown)}`);
});
