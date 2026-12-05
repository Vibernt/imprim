// Protected-resource MCP middleware: RFC 9728 metadata, 60s ES256 Bearer/DPoP verification, revocation, and role ∩ scope enforcement.
import { WorkerAuthError, sha256Hex } from './crypto.mjs';

const MAX_TOKEN_LENGTH = 16384;
const DPOP_REPLAY_TTL_MS = 361000; // 5 min proof window + 60s clock skew + 1s boundary

export function intersectScopes(roleAllowed, tokenScopeString) {
    const tokenScopes = new Set(
        typeof tokenScopeString === 'string'
            ? tokenScopeString.split(/\s+/).filter(Boolean)
            : []
    );
    if (!roleAllowed) return tokenScopes;
    const allowed = roleAllowed instanceof Set ? roleAllowed : new Set(roleAllowed);
    const effective = new Set();
    for (const scope of tokenScopes) {
        if (allowed.has(scope)) effective.add(scope);
    }
    return effective;
}

export function createMcpMiddleware({
    getClient,
    storage,
    roleScopes,
    resolveResource,
    resolveRole,
    requireDpop = false,
    dpopSigningAlgs,
    clockSkewSeconds,
    cors,
    cacheControl,
    headers: defaultMetadataHeaders,
    now = Date.now
}) {
    async function challengeHeaders(request, resourceMetadataUrl, error) {
        const client = await getClient(request);
        const header = client.wwwAuthenticate({
            resourceMetadataUrl,
            ...(error ? { error } : {})
        });
        return { 'www-authenticate': header, 'cache-control': 'no-store' };
    }

    async function handleProtectedResourceMetadata(request, options = {}) {
        const method = request.method.toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
            return new Response(null, { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } });
        }
        const resolved = options.resource
            ? options
            : (typeof resolveResource === 'function' ? await resolveResource(request) : null);
        if (!resolved || !resolved.resource) {
            return Response.json({ error: 'not_found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
        }
        const client = await getClient(request);
        const metadata = client.protectedResourceMetadata({
            resource: resolved.resource,
            scopes: resolved.scopes || [],
            ...((resolved.dpopSigningAlgs || dpopSigningAlgs) ? { dpopSigningAlgs: resolved.dpopSigningAlgs || dpopSigningAlgs } : {})
        });
        const headers = new Headers({
            'content-type': 'application/json; charset=utf-8',
            'cache-control': options.cacheControl ?? resolved.cacheControl ?? cacheControl ?? 'public, max-age=300'
        });
        const effectiveCors = options.cors ?? resolved.cors ?? cors;
        if (effectiveCors === true) headers.set('access-control-allow-origin', '*');
        else if (typeof effectiveCors === 'string' && effectiveCors) headers.set('access-control-allow-origin', effectiveCors);
        for (const extra of [defaultMetadataHeaders, resolved.headers, options.headers]) {
            if (!extra || typeof extra !== 'object') continue;
            for (const [k, v] of Object.entries(extra)) {
                if (v !== undefined && v !== null) headers.set(k, String(v));
            }
        }
        if (method === 'HEAD') return new Response(null, { status: 200, headers });
        return new Response(JSON.stringify(metadata), { status: 200, headers });
    }

    async function authenticateMcp(request, options = {}) {
        const resolved = options.resource
            ? options
            : (typeof resolveResource === 'function' ? await resolveResource(request) : null);
        if (!resolved || !resolved.resource || !resolved.resourceMetadataUrl) {
            throw new WorkerAuthError(500, 'configuration', 'MCP authentication requires resource and resourceMetadataUrl.');
        }
        const { resource, resourceMetadataUrl } = resolved;
        const expectedWorkspaceId = options.workspaceId ?? resolved.workspaceId ?? null;
        const enforceDpop = options.requireDpop ?? resolved.requireDpop ?? requireDpop;
        const activeRoleScopes = options.roleScopes ?? roleScopes;
        const roleResolver = options.resolveRole ?? resolveRole;
        const requiredScopes = options.requiredScopes === undefined
            ? []
            : (Array.isArray(options.requiredScopes) ? options.requiredScopes : [options.requiredScopes]);

        const authHeader = request.headers.get('authorization') || '';
        if (!authHeader) {
            throw new WorkerAuthError(401, 'unauthorized', 'Bearer or DPoP access token is required.', {
                headers: await challengeHeaders(request, resourceMetadataUrl)
            });
        }
        const match = authHeader.match(/^(Bearer|DPoP)\s+([A-Za-z0-9_.-]+)$/i);
        if (!match || match[2].length >= MAX_TOKEN_LENGTH) {
            throw new WorkerAuthError(401, 'invalid_request', 'Malformed authorization header.', {
                headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_request')
            });
        }
        const scheme = match[1].toLowerCase();
        const token = match[2];
        const dpopHeader = request.headers.get('dpop');

        if (enforceDpop && scheme !== 'dpop') {
            throw new WorkerAuthError(401, 'invalid_token', 'A DPoP-bound access token is required for this resource.', {
                headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_token')
            });
        }

        const client = await getClient(request);
        let claims;
        try {
            const dpop = scheme === 'dpop' || dpopHeader !== null
                ? { proof: dpopHeader || '', method: request.method, url: request.url }
                : undefined;
            claims = await client.verifyAccessToken(token, {
                audience: resource,
                ...(dpop ? { dpop } : {}),
                ...(enforceDpop ? { requireDpop: true } : {}),
                ...(clockSkewSeconds !== undefined ? { clockSkewSeconds } : {})
            });
        } catch {
            throw new WorkerAuthError(401, 'invalid_token', 'Invalid, expired, or wrong-audience access token.', {
                headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_token')
            });
        }

        const ts = now();
        if (claims.cnf?.jkt && scheme !== 'dpop') {
            throw new WorkerAuthError(401, 'invalid_token', 'DPoP-bound access tokens must use the DPoP authorization scheme.', {
                headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_token')
            });
        }
        if (claims.dpop_jti) {
            if (!claims.cnf?.jkt) {
                throw new WorkerAuthError(401, 'invalid_token', 'DPoP proof is missing key thumbprint.', {
                    headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_token')
                });
            }
            const proofHash = await sha256Hex(JSON.stringify([claims.iss, claims.cnf.jkt, claims.dpop_jti]));
            const fresh = await storage.admitDpopProof(proofHash, ts + DPOP_REPLAY_TTL_MS, ts);
            if (!fresh) {
                throw new WorkerAuthError(401, 'invalid_token', 'DPoP proof was already used.', {
                    headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_token')
                });
            }
        }

        const userState = await storage.getUserState(claims.sub);
        if (userState && (userState.blocked || userState.deleted || userState.mergedInto)) {
            throw new WorkerAuthError(401, 'invalid_token', 'This account is unavailable.', {
                headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_token')
            });
        }

        if (await storage.isGrantDenied(claims.grant_id, claims.sub, resource, ts)) {
            throw new WorkerAuthError(401, 'invalid_token', 'This agent grant has been revoked.', {
                headers: await challengeHeaders(request, resourceMetadataUrl, 'invalid_token')
            });
        }

        if (expectedWorkspaceId && claims.workspace_id !== undefined && claims.workspace_id !== expectedWorkspaceId) {
            throw new WorkerAuthError(403, 'workspace_mismatch', 'Access token workspace_id does not match this resource.');
        }

        let role = null;
        if (typeof roleResolver === 'function') {
            role = await roleResolver(claims, request);
        } else if (expectedWorkspaceId) {
            const ws = await storage.getWorkspace(expectedWorkspaceId);
            if (!ws || ws.status === 'closed' || ws.closedAt !== null) {
                throw new WorkerAuthError(403, 'workspace_closed', 'This workspace is closed or unavailable.');
            }
            const member = await storage.getWorkspaceMember(expectedWorkspaceId, claims.sub);
            role = member?.role ?? null;
        } else {
            throw new WorkerAuthError(500, 'configuration', 'MCP authentication requires resolveRole or a workspaceId bound to synced storage.');
        }

        if (!role) {
            throw new WorkerAuthError(403, 'membership_required', 'Identity does not hold an active membership for this resource.');
        }

        const tokenScopes = new Set(typeof claims.scope === 'string' ? claims.scope.split(/\s+/).filter(Boolean) : []);
        const roleAllowed = activeRoleScopes ? (activeRoleScopes[role] ?? []) : null;
        const effectiveScopes = intersectScopes(roleAllowed, claims.scope);

        for (const required of requiredScopes) {
            if (!effectiveScopes.has(required)) {
                throw new WorkerAuthError(403, 'insufficient_scope', `Missing required scope "${required}".`, {
                    headers: await challengeHeaders(request, resourceMetadataUrl, 'insufficient_scope')
                });
            }
        }

        return {
            sub: claims.sub,
            grantId: claims.grant_id,
            clientId: claims.client_id,
            resource,
            workspaceId: claims.workspace_id ?? expectedWorkspaceId ?? null,
            accountableSub: claims.accountable_sub ?? null,
            role,
            tokenScopes,
            effectiveScopes,
            dpopJti: claims.dpop_jti ?? null,
            claims
        };
    }

    function mcpErrorResponse(error) {
        if (error instanceof WorkerAuthError) {
            return Response.json(
                { error: error.code, message: error.message },
                { status: error.status, headers: error.headers || { 'cache-control': 'no-store' } }
            );
        }
        throw error;
    }

    return {
        handleProtectedResourceMetadata,
        authenticateMcp,
        mcpErrorResponse
    };
}
