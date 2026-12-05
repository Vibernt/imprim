// Back-channel webhook handler (/auth/imprim/backchannel) for logout, revocation, user and workspace events.
import { WorkerAuthError, isIdentityError } from './crypto.mjs';
import { DEFAULT_DENIAL_TTL_MS, DEFAULT_FENCE_TTL_MS, DEFAULT_REPLAY_TTL_MS } from './storage.mjs';

const DEFAULT_MAX_BODY_BYTES = 16384;
const RETRYABLE_IDENTITY_CODES = new Set(['network', 'discovery', 'jwks', 'configuration', 'temporarily_unavailable', 'unavailable']);
const bcDecoder = new TextDecoder('utf-8', { fatal: true });

export async function readBoundedForm(request, maxBytes = DEFAULT_MAX_BODY_BYTES) {
    const ctype = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ctype !== 'application/x-www-form-urlencoded') {
        throw new WorkerAuthError(415, 'unsupported_media_type', 'Expected application/x-www-form-urlencoded.');
    }
    const contentLength = request.headers.get('content-length');
    if (contentLength !== null && Number(contentLength) > maxBytes) {
        throw new WorkerAuthError(413, 'payload_too_large', `Back-channel body exceeds ${maxBytes} bytes.`);
    }
    if (!request.body) return new URLSearchParams();
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new WorkerAuthError(413, 'payload_too_large', `Back-channel body exceeds ${maxBytes} bytes.`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    let text;
    try {
        text = bcDecoder.decode(merged);
    } catch {
        throw new WorkerAuthError(400, 'invalid_encoding', 'Back-channel body is not valid UTF-8.');
    }
    return new URLSearchParams(text);
}

export function createBackchannelHandler({
    getClient,
    storage,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    replayTtlMs = DEFAULT_REPLAY_TTL_MS,
    fenceTtlMs = DEFAULT_FENCE_TTL_MS,
    denialTtlMs = DEFAULT_DENIAL_TTL_MS,
    validateResource,
    onLogout,
    onRevocation,
    onUserEvent,
    onProfileRefresh,
    onWorkspaceEvent,
    workspaceSync,
    now = Date.now
}) {
    async function handleBackchannel(request, ctx = { waitUntil() {} }) {
        if (request.method.toUpperCase() !== 'POST') {
            return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } });
        }

        let form;
        try {
            form = await readBoundedForm(request, maxBodyBytes);
        } catch (error) {
            if (error instanceof WorkerAuthError) {
                return Response.json({ error: error.code, message: error.message }, { status: error.status, headers: { 'cache-control': 'no-store' } });
            }
            throw error;
        }

        let event;
        try {
            const client = await getClient(request);
            event = await client.verifyBackchannel(form);
            if (event.kind === 'revocation' && typeof validateResource === 'function') {
                const ok = await validateResource(event.claims.resource, event.claims);
                if (!ok) throw new WorkerAuthError(400, 'invalid_resource', 'Revocation resource is not recognized by this application.');
            }
            if (event.kind === 'user' && event.claims.event === 'user-merged') {
                const into = event.claims.data?.into;
                if (typeof into !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(into) || into === event.claims.sub) {
                    throw new WorkerAuthError(400, 'invalid_merge', 'A merge event requires a valid distinct target subject.');
                }
            }
        } catch (error) {
            if (error instanceof WorkerAuthError) {
                return Response.json({ error: error.code, message: error.message }, { status: error.status, headers: { 'cache-control': 'no-store' } });
            }
            if (isIdentityError(error) && RETRYABLE_IDENTITY_CODES.has(error.code)) {
                return Response.json({ error: 'identity_unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } });
            }
            return Response.json({ error: 'invalid_request' }, { status: 400, headers: { 'cache-control': 'no-store' } });
        }

        const ts = now();
        const replayExpiresAt = ts + replayTtlMs;

        // Workspace events record jti ONLY after durable sync succeeds so transient sync errors remain retryable.
        if (event.kind === 'workspace') {
            if (await storage.hasBackchannelEvent(event.claims.jti)) {
                return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
            }
            try {
                if (workspaceSync) {
                    await workspaceSync.handleWorkspaceEvent(event.claims, request);
                }
                if (typeof onWorkspaceEvent === 'function') {
                    await onWorkspaceEvent(event.claims, request);
                }
                await storage.recordBackchannelEvent(event.claims.jti, 'workspace', ts, replayExpiresAt);
            } catch (error) {
                const status = error instanceof WorkerAuthError && error.status >= 400 && error.status < 500 ? error.status : 503;
                return Response.json({ error: error?.code || 'workspace_sync_failed' }, { status, headers: { 'cache-control': 'no-store' } });
            }
            return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
        }

        // Logout, revocation and user events commit replay marker + immediate state effects atomically.
        const { applied } = await storage.applyBackchannelEffect(event, {
            now: ts,
            replayExpiresAt,
            fenceExpiresAt: ts + fenceTtlMs,
            denialExpiresAt: ts + denialTtlMs
        });

        if (applied) {
            if (event.kind === 'logout' && typeof onLogout === 'function') {
                await onLogout(event.claims, request);
            } else if (event.kind === 'revocation' && typeof onRevocation === 'function') {
                await onRevocation(event.claims, request);
            } else if (event.kind === 'user') {
                const waitUntil = typeof ctx?.waitUntil === 'function' ? p => ctx.waitUntil(p) : () => {};
                const refreshProfile = async () => {
                    const client = await getClient(request);
                    const profile = await client.user(event.claims.sub);
                    if (typeof onProfileRefresh === 'function') {
                        await onProfileRefresh(profile, event.claims);
                    }
                    await storage.clearProfileRefreshPending(event.claims.sub, event.claims.toe ?? 0, now());
                    return profile;
                };
                if (typeof onUserEvent === 'function') {
                    await onUserEvent(event.claims, { waitUntil, refreshProfile });
                } else if (event.claims.event === 'user-updated' && typeof onProfileRefresh === 'function') {
                    waitUntil(refreshProfile().catch(() => {}));
                }
            }
        }

        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }

    return { handleBackchannel };
}
