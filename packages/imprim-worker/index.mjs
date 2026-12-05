// Reusable, zero-dependency Cloudflare Worker adapter for Imprim (OIDC, sessions/CSRF, back-channel, MCP, shared workspaces).
import {
    WorkerAuthError, assertOriginSecurity, cookieNameFor, formatCookie, fromB64Url, isIdentityError,
    isLocalhostOrigin, normalizeVerifiedEmail, parseCookies, randomToken, redirectResponse,
    sealJson, sha256Hex, timingSafeEqual, toB64Url, unsealJson, validateReturnPath
} from './crypto.mjs';
import {
    D1_SCHEMA_SQL, DO_SCHEMA_SQL, DEFAULT_DENIAL_TTL_MS, DEFAULT_FENCE_TTL_MS, DEFAULT_REPLAY_TTL_MS,
    buildSchemaSql, createD1Storage, createDurableObjectStorage, createMemoryStorage
} from './storage.mjs';
import { DEFAULT_SESSION_TTL_MS, createSessionManager } from './session.mjs';
import { createOidcHandlers } from './oidc.mjs';
import { createBackchannelHandler, readBoundedForm } from './backchannel.mjs';
import { createMcpMiddleware, intersectScopes } from './mcp.mjs';
import { createWorkspaceSync } from './workspaces.mjs';

export {
    WorkerAuthError,
    D1_SCHEMA_SQL,
    DO_SCHEMA_SQL,
    DEFAULT_SESSION_TTL_MS,
    DEFAULT_REPLAY_TTL_MS,
    DEFAULT_FENCE_TTL_MS,
    DEFAULT_DENIAL_TTL_MS,
    buildSchemaSql,
    createD1Storage,
    createDurableObjectStorage,
    createMemoryStorage,
    isIdentityError,
    isLocalhostOrigin,
    assertOriginSecurity,
    parseCookies,
    cookieNameFor,
    formatCookie,
    validateReturnPath,
    normalizeVerifiedEmail,
    redirectResponse,
    randomToken,
    sha256Hex,
    timingSafeEqual,
    toB64Url,
    fromB64Url,
    sealJson,
    unsealJson,
    readBoundedForm,
    intersectScopes
};

export function createWorkerAuth({
    client,
    issuer,
    origin,
    devHttp = false,
    storage,
    cookiePrefix = 'app',
    csrfHeader = 'x-csrf-token',
    sessionTtlMs = DEFAULT_SESSION_TTL_MS,
    sealingSecret,
    storeIdToken = false,
    defaultReturnTo = '/',
    postLogoutRedirectUri,
    requestProfile = false,
    routes = {},
    onUser,
    backchannel = {},
    mcp = {},
    workspaces
} = {}) {
    if (!client || (typeof client !== 'function' && typeof client !== 'object')) {
        throw new WorkerAuthError(500, 'configuration', 'An imprim-client instance (or resolver function) is required.');
    }
    if (!storage || typeof storage !== 'object') {
        throw new WorkerAuthError(500, 'configuration', 'A storage adapter (D1, Durable Object, or Memory) is required.');
    }

    const getClient = typeof client === 'function' ? client : () => client;

    const sessions = createSessionManager({
        storage,
        origin,
        devHttp,
        cookiePrefix,
        csrfHeader,
        sessionTtlMs,
        sealingSecret,
        storeIdToken
    });

    const workspaceSync = workspaces
        ? createWorkspaceSync({
            getClient,
            storage,
            product: workspaces.product,
            allowedKinds: workspaces.allowedKinds,
            pageSize: workspaces.pageSize,
            onWorkspaceSynced: workspaces.onWorkspaceSynced,
            onWorkspaceClosed: workspaces.onWorkspaceClosed,
            registerResource: workspaces.registerResource
        })
        : null;

    const oidc = createOidcHandlers({
        getClient,
        issuer,
        storage,
        sessions,
        cookiePrefix,
        defaultReturnTo,
        postLogoutRedirectUri,
        requestProfile: requestProfile || Boolean(workspaces),
        storeIdToken,
        onUser,
        syncUserWorkspaces: workspaceSync && workspaces?.syncOnLogin !== false
            ? (sub, req) => workspaceSync.syncMembershipsForUser(sub, req)
            : undefined
    });

    const bc = createBackchannelHandler({
        getClient,
        storage,
        maxBodyBytes: backchannel.maxBodyBytes,
        replayTtlMs: backchannel.replayTtlMs,
        fenceTtlMs: backchannel.fenceTtlMs,
        denialTtlMs: backchannel.denialTtlMs,
        validateResource: backchannel.validateResource,
        onLogout: backchannel.onLogout,
        onRevocation: backchannel.onRevocation,
        onUserEvent: backchannel.onUserEvent,
        onProfileRefresh: backchannel.onProfileRefresh,
        onWorkspaceEvent: backchannel.onWorkspaceEvent,
        workspaceSync
    });

    const mcpApi = createMcpMiddleware({
        getClient,
        storage,
        roleScopes: mcp.roleScopes,
        resolveResource: mcp.resolveResource,
        resolveRole: mcp.resolveRole,
        requireDpop: mcp.requireDpop,
        dpopSigningAlgs: mcp.dpopSigningAlgs,
        clockSkewSeconds: mcp.clockSkewSeconds
    });

    const routePaths = {
        login: routes.login ?? '/auth/login',
        callback: routes.callback ?? '/auth/callback',
        logout: routes.logout ?? '/auth/logout',
        backchannel: routes.backchannel ?? '/auth/imprim/backchannel',
        protectedResourcePrefix: routes.protectedResourcePrefix ?? '/.well-known/oauth-protected-resource'
    };

    async function handleRequest(request, ctx) {
        const pathname = new URL(request.url).pathname;
        if (pathname === routePaths.login && request.method.toUpperCase() === 'GET') {
            return oidc.handleLogin(request);
        }
        if (pathname === routePaths.callback && request.method.toUpperCase() === 'GET') {
            return oidc.handleCallback(request);
        }
        if (pathname === routePaths.logout) {
            return oidc.handleLogout(request);
        }
        if (pathname === routePaths.backchannel) {
            return bc.handleBackchannel(request, ctx);
        }
        if (pathname === routePaths.protectedResourcePrefix || pathname.startsWith(`${routePaths.protectedResourcePrefix}/`)) {
            return mcpApi.handleProtectedResourceMetadata(request);
        }
        return null;
    }

    return {
        origin: sessions.origin,
        cookieNames: {
            session: sessions.sessionCookieName,
            csrf: sessions.csrfCookieName,
            login: oidc.loginCookieName
        },
        routes: routePaths,
        // OIDC handlers
        handleLogin: oidc.handleLogin,
        handleCallback: oidc.handleCallback,
        handleLogout: oidc.handleLogout,
        // Session & CSRF middleware
        issueSession: sessions.issueSession,
        authenticateSession: sessions.authenticateSession,
        requireSession: sessions.requireSession,
        clearSessionCookies: sessions.clearSessionCookies,
        unsealSessionIdToken: sessions.unsealSessionIdToken,
        assertSameOrigin: sessions.assertSameOrigin,
        // Back-channel webhook
        handleBackchannel: bc.handleBackchannel,
        // Protected-resource MCP middleware
        handleProtectedResourceMetadata: mcpApi.handleProtectedResourceMetadata,
        authenticateMcp: mcpApi.authenticateMcp,
        mcpErrorResponse: mcpApi.mcpErrorResponse,
        // Shared workspace sync
        readWorkspaceSnapshot: workspaceSync ? workspaceSync.readWorkspaceSnapshot : null,
        syncWorkspace: workspaceSync ? workspaceSync.syncWorkspace : null,
        handleWorkspaceEvent: workspaceSync ? workspaceSync.handleWorkspaceEvent : null,
        syncMembershipsForUser: workspaceSync ? workspaceSync.syncMembershipsForUser : null,
        sweepWorkspaces: workspaceSync ? workspaceSync.sweepWorkspaces : null,
        // Maintenance & convenience router
        pruneExpired: now => storage.pruneExpired(now),
        handleRequest
    };
}
