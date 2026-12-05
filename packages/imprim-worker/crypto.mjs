// Zero-dependency Web Crypto, cookie, URL and error primitives for Cloudflare Workers and Node 20+.
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class WorkerAuthError extends Error {
    constructor(status, code, message, { headers, details } = {}) {
        super(message || code);
        this.name = 'WorkerAuthError';
        this.status = status;
        this.code = code;
        if (headers) this.headers = headers;
        if (details !== undefined) this.details = details;
    }
}

export function isIdentityError(error) {
    return Boolean(error && error.name === 'IdentityError' && typeof error.code === 'string');
}

export function toB64Url(input) {
    const view = input instanceof Uint8Array ? input : new Uint8Array(input);
    let binary = '';
    for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64Url(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new WorkerAuthError(400, 'invalid_encoding', 'Invalid base64url encoding.');
    const padded = text + '='.repeat((4 - (text.length % 4)) % 4);
    const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

export function randomToken(byteLength = 32) {
    return toB64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Hex(value) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(String(value))));
    let hex = '';
    for (let i = 0; i < digest.length; i++) hex += digest[i].toString(16).padStart(2, '0');
    return hex;
}

export function timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const left = encoder.encode(a);
    const right = encoder.encode(b);
    const len = Math.max(left.length, right.length);
    let diff = left.length ^ right.length;
    for (let i = 0; i < len; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
    return diff === 0;
}

async function importAesKey(secret, usage) {
    if (typeof secret !== 'string' || secret.length < 16) {
        throw new WorkerAuthError(500, 'configuration', 'A sealing secret of at least 16 characters is required.');
    }
    let raw;
    if (/^[0-9a-f]{64}$/i.test(secret)) {
        raw = new Uint8Array(32);
        for (let i = 0; i < 32; i++) raw[i] = parseInt(secret.slice(i * 2, i * 2 + 2), 16);
    } else {
        raw = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(secret)));
    }
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, [usage]);
}

export async function sealJson(secret, value, aad = '') {
    const key = await importAesKey(secret, 'encrypt');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = encoder.encode(JSON.stringify(value));
    const additionalData = encoder.encode(aad);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext);
    return `v1.${toB64Url(iv)}.${toB64Url(new Uint8Array(ciphertext))}`;
}

export async function unsealJson(secret, sealed, aad = '') {
    if (typeof sealed !== 'string') throw new WorkerAuthError(401, 'invalid_sealed_value', 'Invalid sealed value.');
    const parts = sealed.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') throw new WorkerAuthError(401, 'invalid_sealed_value', 'Malformed sealed envelope.');
    const key = await importAesKey(secret, 'decrypt');
    const iv = fromB64Url(parts[1]);
    if (iv.byteLength !== 12) throw new WorkerAuthError(401, 'invalid_sealed_value', 'Invalid sealed IV.');
    const ciphertext = fromB64Url(parts[2]);
    let plaintext;
    try {
        plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(aad) }, key, ciphertext);
    } catch {
        throw new WorkerAuthError(401, 'invalid_sealed_value', 'Could not decrypt sealed value.');
    }
    return JSON.parse(decoder.decode(new Uint8Array(plaintext)));
}

export function isLocalhostOrigin(origin) {
    try {
        const u = new URL(origin);
        return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    } catch {
        return false;
    }
}

export function assertOriginSecurity(origin, devHttp = false) {
    let parsed;
    try { parsed = new URL(origin); } catch {
        throw new WorkerAuthError(500, 'configuration', 'Invalid app origin URL.');
    }
    if (parsed.protocol === 'https:') return parsed.origin;
    if (devHttp && isLocalhostOrigin(parsed.origin)) return parsed.origin;
    if (devHttp) {
        throw new WorkerAuthError(503, 'dev_http_forbidden', 'devHttp is permitted only on http://localhost or http://127.0.0.1.');
    }
    throw new WorkerAuthError(500, 'configuration', 'App origin must use https:// (or pass devHttp: true on localhost).');
}

export function parseCookies(request, { rejectDuplicates = false } = {}) {
    const header = request.headers.get('cookie') || '';
    const jar = {};
    const seen = new Set();
    const guarded = rejectDuplicates === true
        ? null
        : (rejectDuplicates && typeof rejectDuplicates[Symbol.iterator] === 'function' ? new Set(rejectDuplicates) : null);
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const raw = part.slice(idx + 1).trim();
        if (!name) continue;
        if (seen.has(name) && (rejectDuplicates === true || guarded?.has(name))) {
            throw new WorkerAuthError(400, 'duplicate_cookie', `Duplicate cookie "${name}" is not allowed.`);
        }
        seen.add(name);
        try { jar[name] = decodeURIComponent(raw); } catch { jar[name] = raw; }
    }
    return jar;
}

export function validateCookieName(name, secure, label = 'cookieName') {
    if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
        throw new WorkerAuthError(500, 'configuration', `${label} must match /^[A-Za-z0-9_.-]{1,64}$/.`);
    }
    if (!secure && (name.startsWith('__Host-') || name.startsWith('__Secure-'))) {
        throw new WorkerAuthError(500, 'configuration', `${label} cannot use __Host- or __Secure- prefix on non-HTTPS origins.`);
    }
    return name;
}

export function cookieNameFor(base, secure) {
    return secure ? `__Host-${base}` : base;
}

export function formatCookie(name, value, { maxAge, httpOnly = true, secure = true, sameSite = 'Lax', path = '/' } = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`];
    if (httpOnly) parts.push('HttpOnly');
    if (sameSite) parts.push(`SameSite=${sameSite}`);
    if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
    if (secure) parts.push('Secure');
    return parts.join('; ');
}

export function validateReturnPath(value, origin, defaultPath = '/') {
    if (value === null || value === undefined || value === '') return defaultPath;
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') ||
        /[\\\s\x00-\x1f\x7f]/.test(value) || /%(?:2f|5c|0[ad])/i.test(value)) {
        throw new WorkerAuthError(400, 'invalid_return_path', 'Return path must be a same-origin path.');
    }
    let parsed;
    try { parsed = new URL(value, origin); } catch {
        throw new WorkerAuthError(400, 'invalid_return_path', 'Return path must be a same-origin path.');
    }
    if (parsed.origin !== origin || parsed.pathname.startsWith('//')) {
        throw new WorkerAuthError(400, 'invalid_return_path', 'Return path must be a same-origin path.');
    }
    return parsed.pathname + parsed.search + parsed.hash;
}

export function normalizeVerifiedEmail(claims, { requireEmail = true } = {}) {
    if (!claims || typeof claims.sub !== 'string' || !claims.sub.trim()) {
        throw new WorkerAuthError(401, 'invalid_subject', 'Identity must provide a non-empty sub claim.');
    }
    const validEmail = claims.email_verified === true && typeof claims.email === 'string' &&
        claims.email.length <= 320 && /^[^\s@<>\x00-\x1f]+@[^\s@<>\x00-\x1f]+\.[^\s@<>\x1f]+$/.test(claims.email);
    if (!validEmail) {
        if (requireEmail) {
            throw new WorkerAuthError(401, 'unverified_email', 'Identity must provide a verified email address.');
        }
        return { sub: claims.sub, email: null };
    }
    return { sub: claims.sub, email: claims.email.toLowerCase() };
}

export function redirectResponse(location, setCookies = [], status = 303) {
    const headers = new Headers({ location, 'cache-control': 'no-store' });
    for (const value of setCookies) headers.append('set-cookie', value);
    return new Response(null, { status, headers });
}
