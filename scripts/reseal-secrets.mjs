#!/usr/bin/env node
// Generate reviewable D1 SQL to reseal signing_keys and mfa_factors under a new SEALING_KEY.
// This command runs offline and never opens a database connection or prints keys or plaintext secrets.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seal, unseal } from '../apps/server/src/lib/crypto.mjs';
import { ALGORITHMS } from '../apps/server/src/oidc/keys.mjs';
import { quote, requireChange } from './operator-sql.mjs';

const SEALING_HEX = /^[a-f0-9]{64}$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const ENVELOPE_IV = /^[A-Za-z0-9_-]{16}$/;
const ENVELOPE_CIPHERTEXT = /^[A-Za-z0-9_-]{20,}$/;

export const USAGE = `Usage:
  OLD_SEALING_KEY=<64-hex> NEW_SEALING_KEY=<64-hex> node scripts/reseal-secrets.mjs [options] > reseal.sql

Export sealed rows from D1 (single multi-statement command or separate files):
  wrangler d1 execute <db> --remote --json \\
    --command "SELECT kid, sealed_jwk FROM signing_keys; SELECT id, sealed_secret FROM mfa_factors;" \\
    > sealed-export.json

Options:
  --input <file>            JSON export file (reads stdin when omitted). Accepts either:
                            - { "signing_keys": [...], "mfa_factors": [...] }
                            - wrangler d1 execute --json multi-statement output
  --signing-keys <file>     Separate JSON export for signing_keys (array or wrangler --json)
  --mfa-factors <file>      Separate JSON export for mfa_factors (array or wrangler --json)
  --old-key-file <file>     Read OLD_SEALING_KEY from a file instead of the environment
  --new-key-file <file>     Read NEW_SEALING_KEY from a file instead of the environment
  --skip-already-resealed   Skip rows that already unseal under NEW_SEALING_KEY
  --output <file>           Write SQL to <file> instead of stdout
  -h, --help                Show this help

Keys must be supplied via OLD_SEALING_KEY / NEW_SEALING_KEY environment variables
or --old-key-file / --new-key-file, never as literal command-line arguments.`;

class UsageError extends Error {}

function checkKey(value, name) {
    if (typeof value !== 'string' || !SEALING_HEX.test(value))
        throw new Error(`${name} must be 32 bytes encoded as 64 hex characters.`);
}

function checkId(value, table, column) {
    if (typeof value !== 'string' || !value.length || value.length > 200 || CONTROL_CHARS.test(value))
        throw new Error(`${table}: invalid ${column}.`);
}

function checkEnvelope(sealed, table, id) {
    if (typeof sealed !== 'string' || !sealed.length)
        throw new Error(`${table} row "${id}": missing sealed value.`);
    let parsed;
    try { parsed = JSON.parse(sealed); } catch {
        throw new Error(`${table} row "${id}": sealed value is not valid JSON.`);
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 ||
        typeof parsed.iv !== 'string' || !ENVELOPE_IV.test(parsed.iv) ||
        typeof parsed.ciphertext !== 'string' || !ENVELOPE_CIPHERTEXT.test(parsed.ciphertext))
        throw new Error(`${table} row "${id}": malformed sealed envelope.`);
}

function unwrapTableRows(value, tableName) {
    if (value === undefined) return [];
    if (Array.isArray(value)) {
        if (value.length > 0 && value.every(item => item && typeof item === 'object' && Array.isArray(item.results))) {
            const out = [];
            for (const entry of value) {
                if (entry.success === false) throw new Error(`${tableName}: wrangler export reports success=false.`);
                out.push(...entry.results);
            }
            return out;
        }
        return value;
    }
    if (value && typeof value === 'object' && Array.isArray(value.results)) {
        if (value.success === false) throw new Error(`${tableName}: wrangler export reports success=false.`);
        return value.results;
    }
    throw new Error(`${tableName}: expected an array of rows or wrangler d1 --json output.`);
}

function isSigningKeyRow(row) {
    return Boolean(row && typeof row === 'object' && !Array.isArray(row) &&
        Object.hasOwn(row, 'kid') && Object.hasOwn(row, 'sealed_jwk'));
}

function isMfaFactorRow(row) {
    return Boolean(row && typeof row === 'object' && !Array.isArray(row) &&
        Object.hasOwn(row, 'id') && Object.hasOwn(row, 'sealed_secret'));
}

// Normalizes either { signing_keys, mfa_factors } or wrangler d1 execute --json multi-statement output.
export function parseExport(data) {
    if (Array.isArray(data)) {
        if (data.length === 0) return { signing_keys: [], mfa_factors: [] };
        if (data.every(item => item && typeof item === 'object' && !Array.isArray(item) && Array.isArray(item.results))) {
            const signing_keys = [], mfa_factors = [];
            for (const result of data) {
                if (result.success === false) throw new Error('Wrangler export reports success=false.');
                if (!result.results.length) continue;
                const first = result.results[0];
                if (isSigningKeyRow(first)) signing_keys.push(...result.results);
                else if (isMfaFactorRow(first)) mfa_factors.push(...result.results);
                else throw new Error('Unrecognized wrangler result columns; expected (kid, sealed_jwk) or (id, sealed_secret).');
            }
            return { signing_keys, mfa_factors };
        }
        throw new Error('Top-level array must be wrangler d1 execute --json output ([{ results: [...] }]).');
    }
    if (!data || typeof data !== 'object')
        throw new Error('Export JSON must be an object { signing_keys, mfa_factors } or wrangler d1 --json output.');
    const allowed = new Set(['signing_keys', 'mfa_factors']);
    for (const key of Object.keys(data)) {
        if (!allowed.has(key)) throw new Error(`Unexpected top-level key "${key}"; expected "signing_keys" and/or "mfa_factors".`);
    }
    if (!Object.hasOwn(data, 'signing_keys') && !Object.hasOwn(data, 'mfa_factors'))
        throw new Error('Export JSON must contain "signing_keys" and/or "mfa_factors".');
    return {
        signing_keys: unwrapTableRows(data.signing_keys, 'signing_keys'),
        mfa_factors: unwrapTableRows(data.mfa_factors, 'mfa_factors')
    };
}

async function unsealForReseal(sealed, aad, { oldEnv, newEnv, skipAlreadyResealed, table, id }) {
    try {
        return { plain: await unseal(oldEnv, sealed, aad), skipped: false };
    } catch (error) {
        if (error?.name !== 'OperationError')
            throw new Error(`Failed to unseal ${table} row "${id}": ${error?.message || 'decryption failed'}`);
        let alreadyPlain;
        try {
            alreadyPlain = await unseal(newEnv, sealed, aad);
        } catch {
            throw new Error(`Failed to unseal ${table} row "${id}" with OLD_SEALING_KEY (wrong key, wrong AAD, or tampered ciphertext).`);
        }
        if (!skipAlreadyResealed)
            throw new Error(`${table} row "${id}" is already sealed under NEW_SEALING_KEY; rerun with --skip-already-resealed to skip it.`);
        return { plain: alreadyPlain, skipped: true };
    }
}

function verifySigningKeyPlaintext(plain, row) {
    let jwk;
    try { jwk = JSON.parse(plain); } catch {
        throw new Error(`signing_keys row "${row.kid}": decrypted plaintext is not valid JSON.`);
    }
    if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk) || typeof jwk.kty !== 'string' || !jwk.kty.length)
        throw new Error(`signing_keys row "${row.kid}": decrypted plaintext is not a JWK.`);
    if (typeof row.public_jwk === 'string' && typeof row.alg === 'string' && Object.hasOwn(ALGORITHMS, row.alg)) {
        const expected = JSON.stringify(ALGORITHMS[row.alg].publicJwk(jwk));
        if (expected !== row.public_jwk)
            throw new Error(`signing_keys row "${row.kid}": decrypted JWK does not match public_jwk.`);
    }
}

function verifyMfaPlaintext(plain, row) {
    if (typeof plain !== 'string' || !plain.length)
        throw new Error(`mfa_factors row "${row.id}": decrypted secret is empty.`);
}

export async function resealExport(input, { oldKey, newKey, skipAlreadyResealed = false } = {}) {
    checkKey(oldKey, 'OLD_SEALING_KEY');
    checkKey(newKey, 'NEW_SEALING_KEY');
    if (oldKey.toLowerCase() === newKey.toLowerCase())
        throw new Error('NEW_SEALING_KEY must differ from OLD_SEALING_KEY.');

    const { signing_keys, mfa_factors } = parseExport(input);
    const oldEnv = { SEALING_KEY: oldKey }, newEnv = { SEALING_KEY: newKey };

    const seenKids = new Set();
    const resealedKeys = [];
    let skippedSigningKeys = 0;

    for (const row of signing_keys) {
        if (!row || typeof row !== 'object' || Array.isArray(row))
            throw new Error('signing_keys: every row must be an object.');
        checkId(row.kid, 'signing_keys', 'kid');
        if (seenKids.has(row.kid)) throw new Error(`signing_keys: duplicate kid "${row.kid}".`);
        seenKids.add(row.kid);
        checkEnvelope(row.sealed_jwk, 'signing_keys', row.kid);

        const aad = `oidc-signing-key:${row.kid}`;
        const { plain, skipped } = await unsealForReseal(row.sealed_jwk, aad, {
            oldEnv, newEnv, skipAlreadyResealed, table: 'signing_keys', id: row.kid
        });
        verifySigningKeyPlaintext(plain, row);
        if (skipped) { skippedSigningKeys++; continue; }

        const next = await seal(newEnv, plain, aad);
        if (next === row.sealed_jwk)
            throw new Error(`signing_keys row "${row.kid}": resealed ciphertext unexpectedly matched input.`);
        const roundTrip = await unseal(newEnv, next, aad);
        if (roundTrip !== plain)
            throw new Error(`signing_keys row "${row.kid}": round-trip verification failed.`);

        resealedKeys.push({ kid: row.kid, oldSealed: row.sealed_jwk, newSealed: next });
    }

    const seenFactorIds = new Set();
    const resealedFactors = [];
    let skippedMfaFactors = 0;

    for (const row of mfa_factors) {
        if (!row || typeof row !== 'object' || Array.isArray(row))
            throw new Error('mfa_factors: every row must be an object.');
        checkId(row.id, 'mfa_factors', 'id');
        if (seenFactorIds.has(row.id)) throw new Error(`mfa_factors: duplicate id "${row.id}".`);
        seenFactorIds.add(row.id);
        checkEnvelope(row.sealed_secret, 'mfa_factors', row.id);

        const aad = `totp:${row.id}`;
        const { plain, skipped } = await unsealForReseal(row.sealed_secret, aad, {
            oldEnv, newEnv, skipAlreadyResealed, table: 'mfa_factors', id: row.id
        });
        verifyMfaPlaintext(plain, row);
        if (skipped) { skippedMfaFactors++; continue; }

        const next = await seal(newEnv, plain, aad);
        if (next === row.sealed_secret)
            throw new Error(`mfa_factors row "${row.id}": resealed ciphertext unexpectedly matched input.`);
        const roundTrip = await unseal(newEnv, next, aad);
        if (roundTrip !== plain)
            throw new Error(`mfa_factors row "${row.id}": round-trip verification failed.`);

        resealedFactors.push({ id: row.id, oldSealed: row.sealed_secret, newSealed: next });
    }

    const skippedTotal = skippedSigningKeys + skippedMfaFactors;
    const lines = [
        '-- Review before applying with wrangler d1 execute <db> --remote --file reseal.sql.',
        '-- Apply as one transaction. D1 owns transaction boundaries.',
        `-- Resealing ${resealedKeys.length} signing_keys row(s) and ${resealedFactors.length} mfa_factors row(s)` +
            (skippedTotal ? ` (${skippedTotal} skipped as already resealed).` : '.')
    ];

    for (const item of resealedKeys) {
        lines.push(`UPDATE signing_keys SET sealed_jwk=${quote(item.newSealed)} WHERE kid=${quote(item.kid)} AND sealed_jwk=${quote(item.oldSealed)};`);
        lines.push(requireChange);
    }
    for (const item of resealedFactors) {
        lines.push(`UPDATE mfa_factors SET sealed_secret=${quote(item.newSealed)} WHERE id=${quote(item.id)} AND sealed_secret=${quote(item.oldSealed)};`);
        lines.push(requireChange);
    }

    return {
        sql: lines.join('\n') + '\n',
        stats: {
            signingKeys: resealedKeys.length,
            mfaFactors: resealedFactors.length,
            skippedSigningKeys,
            skippedMfaFactors
        }
    };
}

function parseArgs(argv) {
    const opts = { skipAlreadyResealed: false };
    const takeValue = (flag, i) => {
        if (i + 1 >= argv.length) throw new UsageError(`Missing value for ${flag}.`);
        return argv[i + 1];
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
        if (arg === '--skip-already-resealed') { opts.skipAlreadyResealed = true; continue; }
        if (arg === '--old-key' || arg === '--new-key' || arg.startsWith('--old-key=') || arg.startsWith('--new-key='))
            throw new UsageError('Never pass sealing keys as CLI arguments. Use OLD_SEALING_KEY / NEW_SEALING_KEY env vars or --old-key-file / --new-key-file.');
        if (arg === '--input') { opts.input = takeValue(arg, i++); continue; }
        if (arg === '--signing-keys') { opts.signingKeys = takeValue(arg, i++); continue; }
        if (arg === '--mfa-factors') { opts.mfaFactors = takeValue(arg, i++); continue; }
        if (arg === '--old-key-file') { opts.oldKeyFile = takeValue(arg, i++); continue; }
        if (arg === '--new-key-file') { opts.newKeyFile = takeValue(arg, i++); continue; }
        if (arg === '--output') { opts.output = takeValue(arg, i++); continue; }
        throw new UsageError(`Unknown argument: ${arg}`);
    }
    if (opts.input && (opts.signingKeys || opts.mfaFactors))
        throw new UsageError('Use either --input or --signing-keys / --mfa-factors, not both.');
    return opts;
}

async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
}

async function readKey(filePath, envName) {
    if (filePath) return (await readFile(filePath, 'utf8')).trim();
    return (process.env[envName] || '').trim();
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) { process.stdout.write(USAGE + '\n'); return; }

    let data;
    if (opts.signingKeys || opts.mfaFactors) {
        data = {};
        if (opts.signingKeys) data.signing_keys = JSON.parse(await readFile(opts.signingKeys, 'utf8'));
        if (opts.mfaFactors) data.mfa_factors = JSON.parse(await readFile(opts.mfaFactors, 'utf8'));
    } else {
        const raw = opts.input ? await readFile(opts.input, 'utf8') : await readStdin();
        if (!raw.trim()) throw new UsageError('Empty input. Provide --input <file>, --signing-keys / --mfa-factors, or JSON on stdin.');
        data = JSON.parse(raw);
    }

    const oldKey = await readKey(opts.oldKeyFile, 'OLD_SEALING_KEY');
    const newKey = await readKey(opts.newKeyFile, 'NEW_SEALING_KEY');
    const { sql } = await resealExport(data, { oldKey, newKey, skipAlreadyResealed: opts.skipAlreadyResealed });

    if (opts.output) await writeFile(opts.output, sql, { encoding: 'utf8', mode: 0o600 });
    else process.stdout.write(sql);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        if (error instanceof UsageError) {
            process.stderr.write(`${error.message}\n\n${USAGE}\n`);
            process.exitCode = 2;
        } else {
            process.stderr.write(`Error: ${error.message}\n`);
            process.exitCode = 1;
        }
    });
}
