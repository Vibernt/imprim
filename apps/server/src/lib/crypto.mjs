// Web Crypto primitives used across the identity protocol, backed by vendored @vibernt/worker-core.
import { invariant } from './errors.mjs';
import {
    createKeyring,
    fromBase64,
    inspectEnvelope,
    randomToken as wcRandomToken,
    sha256Base64Url,
    sha256Hex,
    timingSafeEqual,
    toBase64Url
} from '../vendor/worker-core/worker-core.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const b64url = bytes => toBase64Url(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes));
export const from64 = value => fromBase64(value);
export const randomToken = () => wcRandomToken(32);
export const sha256 = value => sha256Hex(value);
export const challengeOf = value => sha256Base64Url(value);
// Constant-time equality (delegates to workerd crypto.subtle.timingSafeEqual when available).
export async function safeEqual(a, b) {
    return timingSafeEqual(a, b);
}

const SEALING_HEX = /^[a-f0-9]{64}$/i;
const LEGACY_IV = /^[A-Za-z0-9_-]{16}$/;
const LEGACY_CIPHERTEXT = /^[A-Za-z0-9_-]{20,}$/;

function parseSealingKeys(env) {
    invariant(SEALING_HEX.test(env?.SEALING_KEY || ''), 'key_config', 'SEALING_KEY must be 32 bytes encoded as hex.', 503);
    const active = env.SEALING_KEY;
    const previous = [];
    if (env.SEALING_KEY_PREVIOUS) {
        const raw = typeof env.SEALING_KEY_PREVIOUS === 'string'
            ? env.SEALING_KEY_PREVIOUS.split(',').map(s => s.trim()).filter(Boolean)
            : [];
        invariant(raw.length > 0 && raw.every(k => SEALING_HEX.test(k)), 'key_config', 'SEALING_KEY_PREVIOUS must be 32 bytes encoded as hex.', 503);
        previous.push(...raw);
    }
    return { active, previous };
}

// Per-isolate keyring cache keyed by active + previous hex keys (bounded for tests).
const keyringCache = new Map();
function getKeyring(env) {
    const { active, previous } = parseSealingKeys(env);
    const cacheKey = previous.length ? `${active}|${previous.join(',')}` : active;
    let ring = keyringCache.get(cacheKey);
    if (!ring) {
        if (keyringCache.size >= 32) keyringCache.clear();
        ring = createKeyring({ active, ...(previous.length ? { previous } : {}) });
        keyringCache.set(cacheKey, ring);
    }
    return ring;
}

async function importLegacyAesKey(hex, usage) {
    const bytes = Uint8Array.from(hex.match(/../g), x => parseInt(x, 16));
    return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [usage]);
}

// Recognize both @vibernt/worker-core rotating envelopes (v1.<kid>.<iv>.<ct>) and legacy JSON v1 envelopes.
export function isSealedEnvelope(sealed) {
    if (typeof sealed !== 'string' || !sealed.length) return false;
    if (sealed.startsWith('v1.')) return inspectEnvelope(sealed) !== null;
    if (!sealed.startsWith('{')) return false;
    try {
        const parsed = JSON.parse(sealed);
        return Boolean(
            parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
            parsed.version === 1 &&
            typeof parsed.iv === 'string' && LEGACY_IV.test(parsed.iv) &&
            typeof parsed.ciphertext === 'string' && LEGACY_CIPHERTEXT.test(parsed.ciphertext)
        );
    } catch {
        return false;
    }
}

// True when unseal() failed due to wrong key, unknown kid, wrong AAD, or authentication tag mismatch
// (as opposed to structural envelope corruption or missing/malformed SEALING_KEY config).
export function isUnsealMismatchError(error) {
    return error?.name === 'OperationError' || error?.code === 'KEY_UNAVAILABLE' || error?.code === 'DECRYPT_FAILED';
}

export async function seal(env, value, aad) {
    return getKeyring(env).seal(value, { aad });
}

export async function unseal(env, sealed, aad) {
    const { active, previous } = parseSealingKeys(env);
    if (typeof sealed === 'string' && sealed.startsWith('v1.')) {
        const ring = getKeyring(env);
        try {
            return await ring.open(sealed, { aad });
        } catch (error) {
            if (error?.code === 'INVALID_ENVELOPE' || error?.code === 'INVALID_ENCODING') {
                invariant(false, 'key_unavailable', 'Unsupported sealed key envelope.', 503);
            }
            throw error;
        }
    }
    // Dual-read backward compatibility for legacy JSON v1 envelopes already stored in D1.
    const value = JSON.parse(sealed);
    invariant(value?.version === 1 && typeof value.iv === 'string' && typeof value.ciphertext === 'string',
        'key_unavailable', 'Unsupported sealed key envelope.', 503);
    const params = { name: 'AES-GCM', iv: from64(value.iv), additionalData: encoder.encode(aad) };
    const ciphertext = from64(value.ciphertext);
    let lastError;
    for (const hex of [active, ...previous]) {
        try {
            const key = await importLegacyAesKey(hex, 'decrypt');
            return decoder.decode(await crypto.subtle.decrypt(params, key, ciphertext));
        } catch (error) {
            if (error?.name !== 'OperationError') throw error;
            lastError = error;
        }
    }
    throw lastError;
}
