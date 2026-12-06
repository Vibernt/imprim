import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { world } from './support/world.mjs';
import { seal } from '../apps/server/src/lib/crypto.mjs';
import { signingKey, jwksDocument, forgetJwks } from '../apps/server/src/oidc/keys.mjs';
import { sealTotp, verifySecondFactor } from '../apps/server/src/auth/mfa.mjs';
import { newSecret, fromBase32, currentStep, totpAt } from '../apps/server/src/auth/totp.mjs';
import { parseExport, resealExport } from '../scripts/reseal-secrets.mjs';

const OLD_KEY = 'aa'.repeat(32);
const NEW_KEY = 'bb'.repeat(32);
const WRONG_KEY = 'cc'.repeat(32);

function applyTx(db, sql) {
    db.exec('BEGIN');
    try { db.exec(sql); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
}

async function seedWorld(t) {
    const w = await world(t);
    w.env.SEALING_KEY = OLD_KEY;
    const now = Date.now();
    // Generate real ES256 and RS256 signing keys sealed under OLD_KEY.
    await jwksDocument(w.env, now);
    const esKey = await signingKey(w.env, now, 'ES256');
    const rsaKey = await signingKey(w.env, now, 'RS256');

    // Create a user and a confirmed TOTP factor sealed under OLD_KEY.
    const userId = 'user-reseal-1';
    const factorId = 'factor-reseal-1';
    const totpSecret = newSecret();
    w.env.DB.db.prepare("INSERT INTO users(id,realm_id,email,email_verified,status,created) VALUES(?,'default','person@example.com',1,'active',?)")
        .run(userId, now);
    w.env.DB.db.prepare("INSERT INTO mfa_factors(id,user_id,type,name,sealed_secret,confirmed,created) VALUES(?,?,'totp','Authenticator',?,1,?)")
        .run(factorId, userId, await sealTotp(w.env, factorId, totpSecret), now);

    return { w, esKey, rsaKey, userId, factorId, totpSecret };
}

test('resealExport round-trips signing_keys (ES256 + RS256) and mfa_factors against real SQLite D1 harness', async t => {
    const { w, esKey, rsaKey, userId, factorId, totpSecret } = await seedWorld(t);
    const db = w.env.DB.db;

    const signing_keys = db.prepare('SELECT realm_id, alg, generation, kid, public_jwk, sealed_jwk FROM signing_keys ORDER BY kid').all();
    const mfa_factors = db.prepare('SELECT id, sealed_secret FROM mfa_factors ORDER BY id').all();
    assert.equal(signing_keys.length, 2);
    assert.equal(mfa_factors.length, 1);

    // Export in combined object shape.
    const { sql, stats } = await resealExport({ signing_keys, mfa_factors }, { oldKey: OLD_KEY, newKey: NEW_KEY });
    assert.deepEqual(stats, { signingKeys: 2, mfaFactors: 1, skippedSigningKeys: 0, skippedMfaFactors: 0 });

    // SQL never leaks keys or plaintext secrets.
    assert.ok(!sql.includes(OLD_KEY));
    assert.ok(!sql.includes(NEW_KEY));
    assert.ok(!sql.includes(totpSecret));
    assert.ok(!sql.includes('"d":'));

    // Execute generated SQL in one transaction against SQLite.
    applyTx(db, sql);

    // Server now switches solely to NEW_KEY (no SEALING_KEY_PREVIOUS) and unseals everything cleanly.
    w.env.SEALING_KEY = NEW_KEY;
    delete w.env.SEALING_KEY_PREVIOUS;
    forgetJwks(w.env);

    const esAfter = await signingKey(w.env, Date.now(), 'ES256');
    const rsaAfter = await signingKey(w.env, Date.now(), 'RS256');
    assert.equal(esAfter.kid, esKey.kid);
    assert.equal(rsaAfter.kid, rsaKey.kid);
    const jwks = await jwksDocument(w.env, Date.now());
    assert.deepEqual(jwks.keys.map(k => k.kid).sort(), [esKey.kid, rsaKey.kid].sort());

    const code = await totpAt(fromBase32(totpSecret), currentStep());
    const verified = await verifySecondFactor(w.env, userId, code);
    assert.deepEqual(verified, { kind: 'totp', amr: ['otp'] });

    // Verify OLD_KEY can no longer unseal the resealed rows.
    w.env.SEALING_KEY = OLD_KEY;
    forgetJwks(w.env);
    await assert.rejects(signingKey(w.env, Date.now(), 'ES256'), error => error.code === 'key_unavailable');
    const resealedFactor = db.prepare('SELECT sealed_secret FROM mfa_factors WHERE id=?').get(factorId).sealed_secret;
    assert.notEqual(resealedFactor, mfa_factors[0].sealed_secret);
});

test('parseExport accepts wrangler d1 execute --json multi-statement output including empty tables', async t => {
    const { w } = await seedWorld(t);
    const db = w.env.DB.db;
    const wranglerJson = [
        { results: db.prepare('SELECT kid, sealed_jwk FROM signing_keys').all(), success: true, meta: {} },
        { results: db.prepare('SELECT id, sealed_secret FROM mfa_factors').all(), success: true, meta: {} }
    ];
    const parsed = parseExport(wranglerJson);
    assert.equal(parsed.signing_keys.length, 2);
    assert.equal(parsed.mfa_factors.length, 1);

    const { sql, stats } = await resealExport(wranglerJson, { oldKey: OLD_KEY, newKey: NEW_KEY });
    assert.deepEqual(stats, { signingKeys: 2, mfaFactors: 1, skippedSigningKeys: 0, skippedMfaFactors: 0 });
    applyTx(db, sql);

    // Empty result sets are handled cleanly.
    const empty = await resealExport([{ results: [], success: true }, { results: [], success: true }], { oldKey: OLD_KEY, newKey: NEW_KEY });
    assert.deepEqual(empty.stats, { signingKeys: 0, mfaFactors: 0, skippedSigningKeys: 0, skippedMfaFactors: 0 });
    assert.ok(!empty.sql.includes('UPDATE '));
});

test('skipAlreadyResealed skips rows already under NEW_SEALING_KEY while strict mode refuses them', async t => {
    const { w, factorId } = await seedWorld(t);
    const db = w.env.DB.db;

    // Reseal just the MFA factor first (simulating a partial or interrupted rotation / new row written under NEW_KEY).
    const firstExport = {
        signing_keys: [],
        mfa_factors: db.prepare('SELECT id, sealed_secret FROM mfa_factors').all()
    };
    const first = await resealExport(firstExport, { oldKey: OLD_KEY, newKey: NEW_KEY });
    applyTx(db, first.sql);

    const mixedExport = {
        signing_keys: db.prepare('SELECT kid, sealed_jwk FROM signing_keys').all(),
        mfa_factors: db.prepare('SELECT id, sealed_secret FROM mfa_factors').all()
    };

    // Without --skip-already-resealed, refuse with clear hint naming the row id.
    await assert.rejects(
        resealExport(mixedExport, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        error => error.message.includes(factorId) && error.message.includes('--skip-already-resealed')
    );

    // With --skip-already-resealed, skip the already-resealed MFA row and reseal the signing keys.
    const second = await resealExport(mixedExport, { oldKey: OLD_KEY, newKey: NEW_KEY, skipAlreadyResealed: true });
    assert.deepEqual(second.stats, { signingKeys: 2, mfaFactors: 0, skippedSigningKeys: 0, skippedMfaFactors: 1 });
    assert.ok(!second.sql.includes('UPDATE mfa_factors'));
    assert.ok(second.sql.includes('1 skipped as already resealed'));

    applyTx(db, second.sql);
    w.env.SEALING_KEY = NEW_KEY;
    forgetJwks(w.env);
    await jwksDocument(w.env, Date.now());
});

test('stale row guard aborts the entire transaction when a row changed after export', async t => {
    const { w, esKey } = await seedWorld(t);
    const db = w.env.DB.db;

    const exported = {
        signing_keys: db.prepare('SELECT kid, sealed_jwk FROM signing_keys ORDER BY kid').all(),
        mfa_factors: db.prepare('SELECT id, sealed_secret FROM mfa_factors').all()
    };
    const { sql } = await resealExport(exported, { oldKey: OLD_KEY, newKey: NEW_KEY });

    // Mutate one signing key row in D1 after export (simulating concurrent rotation or stale export).
    const mutated = await seal({ SEALING_KEY: NEW_KEY }, JSON.stringify({ kty: 'EC' }), `oidc-signing-key:${esKey.kid}`);
    db.prepare('UPDATE signing_keys SET sealed_jwk=? WHERE kid=?').run(mutated, esKey.kid);

    const beforeMfa = db.prepare('SELECT sealed_secret FROM mfa_factors').get().sealed_secret;
    assert.throws(() => applyTx(db, sql), /CHECK constraint failed/i);

    // Transaction rolled back completely: MFA row was NOT updated.
    const afterMfa = db.prepare('SELECT sealed_secret FROM mfa_factors').get().sealed_secret;
    assert.equal(afterMfa, beforeMfa);
});

test('negative validation: bad keys, identical keys, wrong old key, tampered ciphertext, swapped AAD, duplicates', async t => {
    const { w, esKey, factorId } = await seedWorld(t);
    const db = w.env.DB.db;
    const valid = {
        signing_keys: db.prepare('SELECT kid, sealed_jwk FROM signing_keys').all(),
        mfa_factors: db.prepare('SELECT id, sealed_secret FROM mfa_factors').all()
    };

    // Bad hex keys
    for (const bad of ['', 'abc', 'zz'.repeat(32), 'aa'.repeat(31), 'aa'.repeat(33)]) {
        await assert.rejects(resealExport(valid, { oldKey: bad, newKey: NEW_KEY }), /OLD_SEALING_KEY must be 32 bytes/);
        await assert.rejects(resealExport(valid, { oldKey: OLD_KEY, newKey: bad }), /NEW_SEALING_KEY must be 32 bytes/);
    }

    // Identical old and new keys (case-insensitive)
    await assert.rejects(resealExport(valid, { oldKey: OLD_KEY, newKey: OLD_KEY }), /must differ/);
    await assert.rejects(resealExport(valid, { oldKey: OLD_KEY, newKey: OLD_KEY.toUpperCase() }), /must differ/);

    // Wrong old key (error must not leak key material)
    await assert.rejects(
        resealExport(valid, { oldKey: WRONG_KEY, newKey: NEW_KEY }),
        error => /Failed to unseal/.test(error.message) && !error.message.includes(WRONG_KEY) && !error.message.includes(NEW_KEY)
    );

    // Tampered ciphertext (v1.<kid>.<iv>.<ct>)
    const parts = valid.mfa_factors[0].sealed_secret.split('.');
    assert.equal(parts.length, 4);
    assert.equal(parts[0], 'v1');
    const flipped = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
    const tampered = [parts[0], parts[1], parts[2], flipped].join('.');
    await assert.rejects(
        resealExport({ signing_keys: [], mfa_factors: [{ id: factorId, sealed_secret: tampered }] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /Failed to unseal mfa_factors/
    );

    // Swapped AAD (ciphertext sealed under one kid/id paired with another)
    await assert.rejects(
        resealExport({ signing_keys: [{ kid: 'different-kid', sealed_jwk: valid.signing_keys[0].sealed_jwk }], mfa_factors: [] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /Failed to unseal signing_keys/
    );
    await assert.rejects(
        resealExport({ signing_keys: [], mfa_factors: [{ id: 'different-factor', sealed_secret: valid.mfa_factors[0].sealed_secret }] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /Failed to unseal mfa_factors/
    );

    // Duplicate IDs
    await assert.rejects(
        resealExport({ signing_keys: [valid.signing_keys[0], valid.signing_keys[0]], mfa_factors: [] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /duplicate kid/
    );
    await assert.rejects(
        resealExport({ signing_keys: [], mfa_factors: [valid.mfa_factors[0], valid.mfa_factors[0]] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /duplicate id/
    );

    // Malformed envelopes and bad export shapes
    await assert.rejects(
        resealExport({ signing_keys: [{ kid: esKey.kid, sealed_jwk: 'not-json' }], mfa_factors: [] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /malformed sealed envelope/
    );
    await assert.rejects(
        resealExport({ signing_keys: [{ kid: esKey.kid, sealed_jwk: JSON.stringify({ version: 2, iv: 'a'.repeat(16), ciphertext: 'a'.repeat(24) }) }], mfa_factors: [] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /malformed sealed envelope/
    );
    await assert.rejects(
        resealExport({ unexpected: [] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /Unexpected top-level key/
    );
    await assert.rejects(
        resealExport([{ results: [], success: false }], { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /success=false/
    );

    // Mismatched public_jwk when alg + public_jwk are present
    const fullKeyRow = db.prepare('SELECT alg, kid, public_jwk, sealed_jwk FROM signing_keys WHERE kid=?').get(esKey.kid);
    await assert.rejects(
        resealExport({ signing_keys: [{ ...fullKeyRow, public_jwk: '{"kty":"EC","crv":"P-256","x":"bad","y":"bad"}' }], mfa_factors: [] }, { oldKey: OLD_KEY, newKey: NEW_KEY }),
        /does not match public_jwk/
    );
});

test('CLI supports stdin + env vars, --old-key-file/--new-key-file + separate exports, --help, and refuses keys in argv', async t => {
    const { w, totpSecret } = await seedWorld(t);
    const db = w.env.DB.db;
    const keysRows = db.prepare('SELECT kid, sealed_jwk FROM signing_keys').all();
    const factorRows = db.prepare('SELECT id, sealed_secret FROM mfa_factors').all();

    // --help works
    const help = spawnSync(process.execPath, ['scripts/reseal-secrets.mjs', '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /wrangler d1 execute/);
    assert.match(help.stdout, /OLD_SEALING_KEY/);

    // Refuses literal keys in CLI argv
    for (const flag of ['--old-key', '--new-key']) {
        const refused = spawnSync(process.execPath, ['scripts/reseal-secrets.mjs', flag, OLD_KEY], { encoding: 'utf8' });
        assert.equal(refused.status, 2);
        assert.match(refused.stderr, /Never pass sealing keys as CLI arguments/);
    }

    // Stdin + env vars
    const stdinRun = spawnSync(process.execPath, ['scripts/reseal-secrets.mjs'], {
        input: JSON.stringify({ signing_keys: keysRows, mfa_factors: factorRows }),
        env: { ...process.env, OLD_SEALING_KEY: OLD_KEY, NEW_SEALING_KEY: NEW_KEY },
        encoding: 'utf8'
    });
    assert.equal(stdinRun.status, 0, stdinRun.stderr);
    assert.equal(stdinRun.stderr, '');
    assert.ok(stdinRun.stdout.includes('UPDATE signing_keys SET sealed_jwk='));
    assert.ok(stdinRun.stdout.includes('UPDATE mfa_factors SET sealed_secret='));
    assert.ok(!stdinRun.stdout.includes(OLD_KEY) && !stdinRun.stdout.includes(NEW_KEY) && !stdinRun.stdout.includes(totpSecret));

    // Separate files + key files + --output
    const dir = mkdtempSync(join(tmpdir(), 'imprim-reseal-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const oldFile = join(dir, 'old.key'), newFile = join(dir, 'new.key');
    const skFile = join(dir, 'sk.json'), mfaFile = join(dir, 'mfa.json'), outFile = join(dir, 'reseal.sql');
    writeFileSync(oldFile, OLD_KEY + '\n', { mode: 0o600 });
    writeFileSync(newFile, NEW_KEY + '\n', { mode: 0o600 });
    writeFileSync(skFile, JSON.stringify([{ results: keysRows, success: true }]));
    writeFileSync(mfaFile, JSON.stringify([{ results: factorRows, success: true }]));

    const fileRun = spawnSync(process.execPath, [
        'scripts/reseal-secrets.mjs',
        '--signing-keys', skFile,
        '--mfa-factors', mfaFile,
        '--old-key-file', oldFile,
        '--new-key-file', newFile,
        '--output', outFile
    ], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(fileRun.status, 0, fileRun.stderr);
    assert.equal(fileRun.stdout, '');
    const generated = readFileSync(outFile, 'utf8');
    applyTx(db, generated);

    w.env.SEALING_KEY = NEW_KEY;
    forgetJwks(w.env);
    await jwksDocument(w.env, Date.now());

    // --input + --skip-already-resealed skips all already-resealed rows cleanly
    const reExport = join(dir, 're-export.json');
    writeFileSync(reExport, JSON.stringify({
        signing_keys: db.prepare('SELECT kid, sealed_jwk FROM signing_keys').all(),
        mfa_factors: db.prepare('SELECT id, sealed_secret FROM mfa_factors').all()
    }));
    const skipRun = spawnSync(process.execPath, [
        'scripts/reseal-secrets.mjs', '--input', reExport, '--skip-already-resealed'
    ], { env: { ...process.env, OLD_SEALING_KEY: OLD_KEY, NEW_SEALING_KEY: NEW_KEY }, encoding: 'utf8' });
    assert.equal(skipRun.status, 0, skipRun.stderr);
    assert.ok(!skipRun.stdout.includes('UPDATE '));
    assert.match(skipRun.stdout, /3 skipped as already resealed/);
});
