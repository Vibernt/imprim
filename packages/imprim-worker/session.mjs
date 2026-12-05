// HttpOnly 7-day session + CSRF cookie middleware with Origin and double-submit verification.
import {
    WorkerAuthError, assertOriginSecurity, cookieNameFor, formatCookie,
    parseCookies, randomToken, sealJson, sha256Hex, timingSafeEqual, unsealJson
} from './crypto.mjs';

export const DEFAULT_SESSION_TTL_MS = 7 * 86400000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createSessionManager({
    storage,
    origin,
    devHttp = false,
    cookiePrefix = 'app',
    csrfHeader = 'x-csrf-token',
    sessionTtlMs = DEFAULT_SESSION_TTL_MS,
    sealingSecret,
    storeIdToken = false
}) {
    const resolvedOrigin = assertOriginSecurity(origin, devHttp);
    const secure = resolvedOrigin.startsWith('https://');
    if (typeof cookiePrefix !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(cookiePrefix)) {
        throw new WorkerAuthError(500, 'configuration', 'cookiePrefix must match /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.');
    }
    if (!Number.isFinite(sessionTtlMs) || sessionTtlMs < 60000) {
        throw new WorkerAuthError(500, 'configuration', 'sessionTtlMs must be at least 60000 ms.');
    }
    if (storeIdToken && (!sealingSecret || typeof sealingSecret !== 'string' || sealingSecret.length < 16)) {
        throw new WorkerAuthError(500, 'configuration', 'sealingSecret (min 16 chars) is required when storeIdToken is enabled.');
    }

    const sessionCookieName = cookieNameFor(`${cookiePrefix}_session`, secure);
    const csrfCookieName = cookieNameFor(`${cookiePrefix}_csrf`, secure);
    const csrfHeaderLower = csrfHeader.toLowerCase();

    function sessionCookies(token, csrf, maxAgeSeconds = Math.floor(sessionTtlMs / 1000)) {
        return [
            formatCookie(sessionCookieName, token, { maxAge: maxAgeSeconds, httpOnly: true, secure, sameSite: 'Lax' }),
            formatCookie(csrfCookieName, csrf, { maxAge: maxAgeSeconds, httpOnly: false, secure, sameSite: 'Lax' })
        ];
    }

    function clearSessionCookies() {
        return sessionCookies('', '', 0);
    }

    function assertSameOrigin(request) {
        const originHeader = request.headers.get('origin');
        if (originHeader) {
            if (originHeader !== resolvedOrigin) {
                throw new WorkerAuthError(403, 'origin_mismatch', 'Cross-origin browser request refused.');
            }
            return;
        }
        const fetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            throw new WorkerAuthError(403, 'origin_mismatch', 'Cross-site browser request refused.');
        }
    }

    async function issueSession({ sub, email, sid = null, authTime = null, idToken, data = null } = {}) {
        if (typeof sub !== 'string' || !sub.trim()) {
            throw new WorkerAuthError(401, 'invalid_subject', 'A valid subject is required to issue a session.');
        }
        if (typeof email !== 'string' || !/^[^\s@<>\x00-\x1f]+@[^\s@<>\x1f]+\.[^\s@<>\x1f]+$/.test(email)) {
            throw new WorkerAuthError(401, 'unverified_email', 'A valid email is required to issue a session.');
        }
        if (sid !== null && (typeof sid !== 'string' || !sid)) {
            throw new WorkerAuthError(401, 'invalid_session', 'Invalid session id.');
        }
        if (authTime !== null && (!Number.isInteger(authTime) || authTime < 0 || authTime > Math.floor(Date.now() / 1000) + 60)) {
            throw new WorkerAuthError(401, 'invalid_session', 'Invalid authentication time.');
        }
        if (storeIdToken && (typeof idToken !== 'string' || !idToken)) {
            throw new WorkerAuthError(401, 'missing_id_token', 'A verified ID token is required when storeIdToken is enabled.');
        }

        const rawSession = randomToken(32);
        const rawCsrf = randomToken(32);
        const hash = await sha256Hex(rawSession);
        const csrfHash = await sha256Hex(rawCsrf);
        const now = Date.now();
        const expiresAt = now + sessionTtlMs;
        const idTokenSealed = storeIdToken && idToken
            ? await sealJson(sealingSecret, { idToken }, `imprim-session:${hash}`)
            : null;

        const record = {
            hash,
            sub,
            email: email.toLowerCase(),
            csrfHash,
            sid,
            authTime,
            idTokenSealed,
            data,
            expiresAt
        };
        const created = await storage.createSession(record, now);
        if (!created) {
            throw new WorkerAuthError(401, 'session_revoked', 'Identity session was logged out or account is unavailable.');
        }
        return {
            session: {
                hash,
                sub: record.sub,
                email: record.email,
                sid,
                authTime,
                idTokenSealed,
                data,
                expiresAt
            },
            csrf: rawCsrf,
            cookies: sessionCookies(rawSession, rawCsrf)
        };
    }

    async function authenticateSession(request, { mutation, csrfToken } = {}) {
        const jar = parseCookies(request);
        const rawSession = jar[sessionCookieName];
        if (!rawSession) return null;
        const hash = await sha256Hex(rawSession);
        const row = await storage.getSession(hash, Date.now());
        if (!row) return null;

        const checkMutation = mutation === undefined ? !SAFE_METHODS.has(request.method.toUpperCase()) : Boolean(mutation);
        if (checkMutation) {
            assertSameOrigin(request);
            const supplied = csrfToken !== undefined ? String(csrfToken) : (request.headers.get(csrfHeaderLower) || '');
            const cookieCsrf = jar[csrfCookieName] || '';
            if (!supplied || !cookieCsrf || !timingSafeEqual(supplied, cookieCsrf)) {
                throw new WorkerAuthError(403, 'csrf_invalid', 'Missing or invalid CSRF token.');
            }
            const suppliedHash = await sha256Hex(supplied);
            if (!timingSafeEqual(suppliedHash, row.csrfHash)) {
                throw new WorkerAuthError(403, 'csrf_invalid', 'Missing or invalid CSRF token.');
            }
        }
        return {
            hash: row.hash,
            sub: row.sub,
            email: row.email,
            sid: row.sid,
            authTime: row.authTime,
            idTokenSealed: row.idTokenSealed,
            data: row.data,
            expiresAt: row.expiresAt
        };
    }

    async function requireSession(request, options = {}) {
        const session = await authenticateSession(request, options);
        if (!session) throw new WorkerAuthError(401, 'unauthorized', 'Authentication is required.');
        return session;
    }

    async function unsealSessionIdToken(session) {
        if (!session?.idTokenSealed || !sealingSecret) return null;
        const payload = await unsealJson(sealingSecret, session.idTokenSealed, `imprim-session:${session.hash}`);
        return typeof payload?.idToken === 'string' ? payload.idToken : null;
    }

    return {
        origin: resolvedOrigin,
        secure,
        sessionCookieName,
        csrfCookieName,
        csrfHeader: csrfHeaderLower,
        sessionCookies,
        clearSessionCookies,
        assertSameOrigin,
        issueSession,
        authenticateSession,
        requireSession,
        unsealSessionIdToken
    };
}
