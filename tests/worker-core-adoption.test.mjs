// Regression tests for @vibernt/worker-core v0.1.0 adoption:
// SHA-256 vendor manifest pinning, 100% dual-read backward compatibility for legacy JSON v1 sealed envelopes,
// rotating v1.<kid>.<iv>.<ct> envelopes, constant-time safeEqual, and SSRF/egress hardening.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { world } from './support/world.mjs';
import { b64url, isSealedEnvelope, safeEqual, seal, unseal } from '../apps/server/src/lib/crypto.mjs';
import { inspectEnvelope } from '../apps/server/src/vendor/worker-core/worker-core.mjs';
import { signingKey, jwksDocument, forgetJwks } from '../apps/server/src/oidc/keys.mjs';
import { verifySecondFactor } from '../apps/server/src/auth/mfa.mjs';
import { newSecret, fromBase32, currentStep, totpAt } from '../apps/server/src/auth/totp.mjs';
import { publicHttpsUrl } from '../apps/server/src/realms/realm.mjs';
import { publicAddress } from '../apps/server/src/agents/metadata-http.mjs';
import { resealExport } from '../scripts/reseal-secrets.mjs';

const KEY_A = '11'.repeat(32);
const KEY_B = '22'.repeat(32);
const KEY_C = '33'.repeat(32);

// Produce an exact pre-migration legacy JSON v1 envelope (identical to rows already stored in live D1).
async function legacySeal(hexKey, value, aad) {
    const encoder = new TextEncoder();
    const raw = Uint8Array.from(hexKey.match(/../g), x => parseInt(x, 16));
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(aad) }, key, encoder.encode(value));
    return JSON.stringify({ version: 1, iv: b64url(iv), ciphertext: b64url(ct) });
}

test('vendored @vibernt/worker-core matches manifest_sha256 and file SHA-256 hashes', async () => {
    const dir = new URL('../apps/server/src/vendor/worker-core/', import.meta.url);
    const sha = buf => createHash('sha256').update(buf).digest('hex');
    const manifest = JSON.parse(await readFile(new URL('manifest.json', dir), 'utf8'));
    assert.equal(manifest.package, '@vibernt/worker-core');
    assert.equal(manifest.version, '0.1.0');
    const base = { package: manifest.package, version: manifest.version, commit: manifest.commit, files: manifest.files };
    const canonical = JSON.stringify(Object.fromEntries(Object.keys(base).sort().map(k => [k, base[k]])));
    assert.equal(sha(canonical), manifest.manifest_sha256);
    for (const file of ['worker-core.mjs', 'worker-core.d.mts', 'README.md']) {
        const buf = await readFile(new URL(file, dir));
        assert.equal(buf.byteLength, manifest.files[file].bytes, file);
        assert.equal(sha(buf), manifest.files[file].sha256, file);
    }
});

test('dual-read crypto: new seals emit v1.<kid>.<iv>.<ct> while legacy JSON v1 envelopes remain 100% readable across rotation', async () => {
    const aad = 'totp:factor-legacy-1';
    const legacy = await legacySeal(KEY_A, 'JBSWY3DPEHPK3PXP', aad);
    assert.equal(isSealedEnvelope(legacy), true);
    assert.equal(inspectEnvelope(legacy), null);

    // Legacy JSON v1 opens with active key.
    assert.equal(await unseal({ SEALING_KEY: KEY_A }, legacy, aad), 'JBSWY3DPEHPK3PXP');
    // Legacy JSON v1 opens via SEALING_KEY_PREVIOUS (single and comma-separated).
    assert.equal(await unseal({ SEALING_KEY: KEY_B, SEALING_KEY_PREVIOUS: KEY_A }, legacy, aad), 'JBSWY3DPEHPK3PXP');
    assert.equal(await unseal({ SEALING_KEY: KEY_C, SEALING_KEY_PREVIOUS: `${KEY_B}, ${KEY_A}` }, legacy, aad), 'JBSWY3DPEHPK3PXP');
    // Legacy JSON v1 fails closed with wrong key or wrong AAD.
    await assert.rejects(unseal({ SEALING_KEY: KEY_B }, legacy, aad));
    await assert.rejects(unseal({ SEALING_KEY: KEY_A }, legacy, 'totp:other'));

    // New seals emit worker-core v1.<kid>.<iv>.<ct> format.
    const modern = await seal({ SEALING_KEY: KEY_B }, 'MODERN-SECRET', aad);
    assert.equal(isSealedEnvelope(modern), true);
    const info = inspectEnvelope(modern);
    assert.ok(info && info.version === 'v1' && info.kid.length === 16 && info.ivLength === 12);
    assert.equal(await unseal({ SEALING_KEY: KEY_B }, modern, aad), 'MODERN-SECRET');
    assert.equal(await unseal({ SEALING_KEY: KEY_C, SEALING_KEY_PREVIOUS: `${KEY_A},${KEY_B}` }, modern, aad), 'MODERN-SECRET');
    await assert.rejects(unseal({ SEALING_KEY: KEY_A }, modern, aad));
    await assert.rejects(unseal({ SEALING_KEY: KEY_B }, modern, 'totp:other'));
});

test('dual-read end-to-end: legacy JSON v1 signing_keys and mfa_factors in D1 work live and reseal cleanly to v1.<kid>.<iv>.<ct>', async t => {
    const w = await world(t);
    w.env.SEALING_KEY = KEY_A;
    const db = w.env.DB.db;
    const now = Date.now();

    // Seed real ES256 & RS256 signing keys using the legacy JSON v1 envelope format.
    const esPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const esJwk = await crypto.subtle.exportKey('jwk', esPair.privateKey);
    const esPub = { kty: esJwk.kty, crv: esJwk.crv, x: esJwk.x, y: esJwk.y };
    const esKid = 'legacy-es256-kid';
    const esLegacy = await legacySeal(KEY_A, JSON.stringify(esJwk), `oidc-signing-key:${esKid}`);

    const rsPair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
    const rsJwk = await crypto.subtle.exportKey('jwk', rsPair.privateKey);
    const rsPub = { kty: rsJwk.kty, n: rsJwk.n, e: rsJwk.e };
    const rsKid = 'legacy-rs256-kid';
    const rsLegacy = await legacySeal(KEY_A, JSON.stringify(rsJwk), `oidc-signing-key:${rsKid}`);

    db.prepare('INSERT INTO signing_keys(realm_id,alg,generation,kid,public_jwk,sealed_jwk,created_at,activates_at) VALUES(?,?,?,?,?,?,?,?)')
        .run('default', 'ES256', 1, esKid, JSON.stringify(esPub), esLegacy, now, now);
    db.prepare('INSERT INTO signing_keys(realm_id,alg,generation,kid,public_jwk,sealed_jwk,created_at,activates_at) VALUES(?,?,?,?,?,?,?,?)')
        .run('default', 'RS256', 1, rsKid, JSON.stringify(rsPub), rsLegacy, now, now);

    // Seed a confirmed TOTP factor using the legacy JSON v1 envelope format.
    const userId = 'legacy-user-1', factorId = 'legacy-factor-1', totpSecret = newSecret();
    const totpLegacy = await legacySeal(KEY_A, totpSecret, `totp:${factorId}`);
    db.prepare("INSERT INTO users(id,realm_id,email,email_verified,status,created) VALUES(?,'default','legacy@example.com',1,'active',?)").run(userId, now);
    db.prepare("INSERT INTO mfa_factors(id,user_id,type,name,sealed_secret,confirmed,created) VALUES(?,?,'totp','Legacy',?,1,?)")
        .run(factorId, userId, totpLegacy, now);

    // Live signing, JWKS, and TOTP verification all work transparently on legacy JSON v1 rows.
    forgetJwks(w.env);
    assert.equal((await signingKey(w.env, now, 'ES256')).kid, esKid);
    assert.equal((await signingKey(w.env, now, 'RS256')).kid, rsKid);
    assert.deepEqual((await jwksDocument(w.env, now)).keys.map(k => k.kid).sort(), [esKid, rsKid].sort());
    const code = await totpAt(fromBase32(totpSecret), currentStep());
    assert.deepEqual(await verifySecondFactor(w.env, userId, code), { kind: 'totp', amr: ['otp'] });

    // Offline reseal tool reads legacy JSON v1 rows and upgrades them to v1.<kid>.<iv>.<ct> under KEY_B.
    const exported = {
        signing_keys: db.prepare('SELECT alg, kid, public_jwk, sealed_jwk FROM signing_keys ORDER BY kid').all(),
        mfa_factors: db.prepare('SELECT id, sealed_secret FROM mfa_factors ORDER BY id').all()
    };
    const { sql, stats } = await resealExport(exported, { oldKey: KEY_A, newKey: KEY_B });
    assert.deepEqual(stats, { signingKeys: 2, mfaFactors: 1, skippedSigningKeys: 0, skippedMfaFactors: 0 });
    db.exec('BEGIN');
    db.exec(sql);
    db.exec('COMMIT');

    const upgradedKey = db.prepare('SELECT sealed_jwk FROM signing_keys WHERE kid=?').get(esKid).sealed_jwk;
    const upgradedFactor = db.prepare('SELECT sealed_secret FROM mfa_factors WHERE id=?').get(factorId).sealed_secret;
    assert.ok(inspectEnvelope(upgradedKey), 'signing key resealed into v1.<kid>.<iv>.<ct>');
    assert.ok(inspectEnvelope(upgradedFactor), 'mfa factor resealed into v1.<kid>.<iv>.<ct>');

    w.env.SEALING_KEY = KEY_B;
    forgetJwks(w.env);
    assert.equal((await signingKey(w.env, now, 'ES256')).kid, esKid);
    assert.equal((await signingKey(w.env, now, 'RS256')).kid, rsKid);
});

test('SSRF/egress hardening via @vibernt/worker-core: publicHttpsUrl and publicAddress', () => {
    for (const bad of [
        'https://sso.acme.test', 'https://idp.invalid', 'https://host.localdomain', 'https://app.corp',
        'https://int.intranet', 'https://box.private', 'https://1.1.1.1.in-addr.arpa', 'https://hidden.onion',
        'https://metadata.google.internal', 'https://instance-data', 'https://singlelabel',
        'https://8.8.8.8', 'https://[2606:4700:4700::1111]', 'https://0177.0.0.1', 'https://0x7f000001'
    ]) {
        assert.equal(publicHttpsUrl(bad), null, `publicHttpsUrl must reject ${bad}`);
    }
    assert.equal(publicHttpsUrl('https://sso.acme.example/oidc'), 'https://sso.acme.example/oidc');
    assert.equal(publicHttpsUrl('https://sso.acme.example/oidc?a=1', { allowQuery: false }), null);
    assert.equal(publicHttpsUrl('https://sso.acme.example/oidc?a=1', { allowQuery: true }), 'https://sso.acme.example/oidc?a=1');

    // Azure Wireserver, metadata, CGNAT, octal/hex/decimal IPv4, IPv4-mapped IPv6, NAT64, ULA.
    for (const badIp of ['168.63.129.16', '169.254.169.254', '100.64.0.1', '0177.0.0.1', '0x7f000001', '2130706433', 'fd00:ec2::254', '::ffff:169.254.169.254']) {
        assert.equal(publicAddress(badIp), false, `publicAddress must reject ${badIp}`);
    }
    assert.equal(publicAddress('93.184.216.34'), true);
    assert.equal(publicAddress('2606:4700:4700::1111'), true);
});

test('safeEqual provides constant-time equality across matching, mismatched, and invalid inputs', async () => {
    assert.equal(await safeEqual('secret-token-123', 'secret-token-123'), true);
    assert.equal(await safeEqual('secret-token-123', 'secret-token-124'), false);
    assert.equal(await safeEqual('short', 'much-longer-string'), false);
    assert.equal(await safeEqual('', ''), true);
    assert.equal(await safeEqual('abc', null), false);
    assert.equal(await safeEqual(undefined, 'abc'), false);
});
