import type {
    AccessClaims,
    BackchannelEvent,
    Claims,
    DpopSigningAlg,
    IdentityClient,
    LogoutClaims,
    RevocationClaims,
    UserEventClaims,
    WorkspaceEventClaims,
    WorkspaceKind,
    WorkspaceRole
} from '../imprim-client/index.d.ts';

export class WorkerAuthError extends Error {
    readonly status: number;
    readonly code: string;
    readonly headers?: Record<string, string>;
    readonly details?: unknown;
    constructor(status: number, code: string, message?: string, options?: { headers?: Record<string, string>; details?: unknown });
}

export const D1_SCHEMA_SQL: string;
export const DO_SCHEMA_SQL: string;
export const DEFAULT_SESSION_TTL_MS: number;
export const DEFAULT_REPLAY_TTL_MS: number;
export const DEFAULT_FENCE_TTL_MS: number;
export const DEFAULT_DENIAL_TTL_MS: number;

export function buildSchemaSql(prefix?: string): string;
export function isIdentityError(error: unknown): boolean;
export function isLocalhostOrigin(origin: string): boolean;
export function assertOriginSecurity(origin: string, devHttp?: boolean): string;
export function parseCookies(
    request: Request,
    options?: { rejectDuplicates?: boolean | Iterable<string> }
): Record<string, string>;
export function cookieNameFor(base: string, secure: boolean): string;
export function validateCookieName(name: string, secure: boolean, label?: string): string;
export function formatCookie(
    name: string,
    value: string,
    options?: { maxAge?: number; httpOnly?: boolean; secure?: boolean; sameSite?: 'Lax' | 'Strict' | 'None'; path?: string }
): string;
export function validateReturnPath(value: string | null | undefined, origin: string, defaultPath?: string): string;
export function normalizeVerifiedEmail(claims: Partial<Claims>, options?: { requireEmail?: true }): { sub: string; email: string };
export function normalizeVerifiedEmail(claims: Partial<Claims>, options: { requireEmail: false }): { sub: string; email: string | null };
export function normalizeVerifiedEmail(claims: Partial<Claims>, options?: { requireEmail?: boolean }): { sub: string; email: string | null };
export function redirectResponse(location: string, setCookies?: string[], status?: number): Response;
export function randomToken(byteLength?: number): string;
export function sha256Hex(value: string): Promise<string>;
export function timingSafeEqual(a: string, b: string): boolean;
export function toB64Url(input: ArrayBuffer | Uint8Array): string;
export function fromB64Url(text: string): Uint8Array;
export function sealJson(secret: string, value: unknown, aad?: string): Promise<string>;
export function unsealJson<T = unknown>(secret: string, sealed: string, aad?: string): Promise<T>;
export function readBoundedForm(request: Request, maxBytes?: number): Promise<URLSearchParams>;
export function intersectScopes(roleAllowed: Iterable<string> | null | undefined, tokenScopeString: string): Set<string>;

export interface SessionRecord<TData = unknown> {
    hash: string;
    sub: string;
    email: string | null;
    csrfHash?: string;
    sid: string | null;
    authTime: number | null;
    idTokenSealed: string | null;
    data: TData | null;
    expiresAt: number;
}

export interface UserStateRecord {
    sub: string;
    blocked: boolean;
    deleted: boolean;
    mergedInto: string | null;
    profileToe: number;
    profileRefreshPending: boolean;
    updatedAt: number;
}

export interface StoredWorkspace {
    workspaceId: string;
    name: string;
    kind: WorkspaceKind;
    status: 'active' | 'closed';
    products: string[];
    version: number;
    closedAt: number | null;
    finalClosed: boolean;
    syncedAt: number;
}

export interface StoredWorkspaceMember {
    sub: string;
    email: string;
    role: WorkspaceRole;
}

export interface StoredWorkspaceMembership extends StoredWorkspace {
    role: WorkspaceRole;
}

export interface WorkspaceSnapshotInput {
    workspaceId: string;
    name: string;
    kind: WorkspaceKind;
    status: 'active' | 'closed';
    products: string[];
    version: number;
    closedAt?: number | null;
    finalClosed?: boolean;
    syncedAt?: number;
    members: StoredWorkspaceMember[];
    allowSameVersion?: boolean;
}

export interface WorkerAuthStorage {
    putLoginTx(hash: string, expiresAt: number): Promise<void>;
    consumeLoginTx(hash: string, now?: number): Promise<boolean>;
    createSession(record: Required<Pick<SessionRecord, 'hash' | 'sub' | 'email' | 'expiresAt'>> & { csrfHash: string } & Partial<SessionRecord>, now?: number): Promise<boolean>;
    getSession(hash: string, now?: number): Promise<(SessionRecord & { csrfHash: string }) | null>;
    deleteSession(hash: string): Promise<void>;
    deleteSessionsBySid(sid: string): Promise<void>;
    deleteSessionsBySub(sub: string): Promise<void>;
    hasBackchannelEvent(jti: string): Promise<boolean>;
    recordBackchannelEvent(jti: string, kind: string, now: number, expiresAt: number): Promise<boolean>;
    applyBackchannelEffect(
        event: BackchannelEvent,
        options?: { now?: number; replayExpiresAt?: number; fenceExpiresAt?: number; denialExpiresAt?: number }
    ): Promise<{ applied: boolean }>;
    clearProfileRefreshPending(sub: string, toe: number, now?: number): Promise<void>;
    isGrantDenied(grantId: string, sub: string, resource: string, now?: number): Promise<boolean>;
    getUserState(sub: string): Promise<UserStateRecord | null>;
    admitDpopProof(hash: string, expiresAt: number, now?: number): Promise<boolean>;
    getWorkspace(workspaceId: string): Promise<StoredWorkspace | null>;
    getWorkspaceMember(workspaceId: string, sub: string): Promise<StoredWorkspaceMember | null>;
    listWorkspaceMembers(workspaceId: string): Promise<StoredWorkspaceMember[]>;
    listWorkspacesForSub(sub: string): Promise<StoredWorkspaceMembership[]>;
    listActiveWorkspaces(limit?: number): Promise<StoredWorkspace[]>;
    saveWorkspaceSnapshot(snapshot: WorkspaceSnapshotInput): Promise<{ updated: boolean; workspace: StoredWorkspace | null }>;
    pruneExpired(now?: number): Promise<void>;
}

export function createMemoryStorage(): WorkerAuthStorage;
export function createD1Storage(db: unknown, options?: { tablePrefix?: string }): WorkerAuthStorage;
export function createDurableObjectStorage(
    sqlOrStorage: unknown,
    options?: { tablePrefix?: string; initSchema?: boolean }
): WorkerAuthStorage;

export interface ResolvedMcpResource {
    resource: string;
    resourceMetadataUrl: string;
    scopes?: string[];
    workspaceId?: string | null;
    requireDpop?: boolean;
    dpopSigningAlgs?: DpopSigningAlg[];
    cors?: boolean | string;
    cacheControl?: string;
    headers?: Record<string, string>;
}

export interface McpAuthContext {
    sub: string;
    grantId: string;
    clientId: string;
    resource: string;
    workspaceId: string | null;
    accountableSub: string | null;
    role: string;
    tokenScopes: Set<string>;
    effectiveScopes: Set<string>;
    dpopJti: string | null;
    claims: AccessClaims;
}

export interface CallbackUserContext {
    sub: string;
    email: string | null;
    name: string | null;
    authoritativeName: boolean;
    sid: string | null;
    authTime: number | null;
    invite: string | null;
    claims: Claims;
    workspaces: { synced: unknown[]; workspaces: StoredWorkspaceMembership[] } | null;
}

export interface WorkerAuthConfig {
    client: IdentityClient | ((request?: Request) => IdentityClient | Promise<IdentityClient>);
    issuer?: string;
    origin: string;
    devHttp?: boolean;
    storage: WorkerAuthStorage;
    cookiePrefix?: string;
    hostPrefix?: boolean;
    cookieNames?: {
        session?: string;
        csrf?: string;
        login?: string;
    };
    csrfHeader?: string;
    sessionTtlMs?: number;
    sealingSecret?: string;
    storeIdToken?: boolean;
    requireEmail?: boolean;
    rejectDuplicateCookies?: boolean | 'all';
    now?: () => number;
    defaultReturnTo?: string;
    postLogoutRedirectUri?: string;
    requestProfile?: boolean;
    routes?: {
        login?: string;
        callback?: string;
        logout?: string;
        backchannel?: string;
        protectedResourcePrefix?: string;
    };
    onUser?: (
        user: CallbackUserContext,
        request: Request
    ) => Promise<void | { allowed?: boolean; code?: string; message?: string; sessionData?: unknown }> | void | { allowed?: boolean; code?: string; message?: string; sessionData?: unknown };
    backchannel?: {
        maxBodyBytes?: number;
        replayTtlMs?: number;
        fenceTtlMs?: number;
        denialTtlMs?: number;
        validateResource?: (resource: string, claims: RevocationClaims) => boolean | Promise<boolean>;
        onLogout?: (claims: LogoutClaims, request: Request) => void | Promise<void>;
        onRevocation?: (claims: RevocationClaims, request: Request) => void | Promise<void>;
        onUserEvent?: (
            claims: UserEventClaims,
            helpers: {
                waitUntil: (promise: Promise<unknown>) => void;
                refreshProfile: () => Promise<{ sub: string; email: string; email_verified: boolean; name: string | null }>;
            }
        ) => void | Promise<void>;
        onProfileRefresh?: (
            profile: { sub: string; email: string; email_verified: boolean; name: string | null },
            claims: UserEventClaims
        ) => void | Promise<void>;
        onWorkspaceEvent?: (claims: WorkspaceEventClaims, request: Request) => void | Promise<void>;
    };
    mcp?: {
        roleScopes?: Record<string, readonly string[]>;
        resolveResource?: (request: Request) => ResolvedMcpResource | null | Promise<ResolvedMcpResource | null>;
        resolveRole?: (claims: AccessClaims, request: Request) => string | null | Promise<string | null>;
        requireDpop?: boolean;
        dpopSigningAlgs?: DpopSigningAlg[];
        clockSkewSeconds?: number;
        cors?: boolean | string;
        cacheControl?: string;
        headers?: Record<string, string>;
        metadataHeaders?: Record<string, string>;
    };
    workspaces?: {
        product?: string;
        allowedKinds?: WorkspaceKind[];
        pageSize?: number;
        syncOnLogin?: boolean;
        onWorkspaceSynced?: (
            snapshot: { workspace: StoredWorkspace; members: StoredWorkspaceMember[]; skipped: number },
            meta: { previous: StoredWorkspace | null; reopened: boolean }
        ) => void | Promise<void>;
        onWorkspaceClosed?: (
            workspaceId: string,
            meta: { missing: boolean; finalClosed: boolean; previous: StoredWorkspace | null; workspace: StoredWorkspace | null }
        ) => void | Promise<void>;
        registerResource?: (workspace: StoredWorkspace) => { resource: string; name?: string } | null | Promise<{ resource: string; name?: string } | null>;
    };
}

export interface WorkerAuth {
    readonly origin: string;
    readonly cookieNames: { session: string; csrf: string; login: string };
    readonly routes: {
        login: string;
        callback: string;
        logout: string;
        backchannel: string;
        protectedResourcePrefix: string;
    };
    handleLogin(
        request: Request,
        options?: { returnTo?: string; invite?: string; prompt?: string; loginHint?: string; method?: string; acrValues?: string; maxAge?: number; profile?: boolean }
    ): Promise<Response>;
    handleCallback(request: Request, options?: { returnTo?: string }): Promise<Response>;
    handleLogout(request: Request, options?: { postLogoutRedirectUri?: string; state?: string; localOnly?: boolean; json?: boolean }): Promise<Response>;
    issueSession(params: { sub: string; email?: string | null; sid?: string | null; authTime?: number | null; idToken?: string; data?: unknown; requireIdToken?: boolean }): Promise<{ session: SessionRecord; csrf: string; cookies: string[] }>;
    authenticateSession(request: Request, options?: { mutation?: boolean; csrfToken?: string }): Promise<SessionRecord | null>;
    requireSession(request: Request, options?: { mutation?: boolean; csrfToken?: string }): Promise<SessionRecord>;
    clearSessionCookies(): string[];
    unsealSessionIdToken(session: SessionRecord): Promise<string | null>;
    assertSameOrigin(request: Request): void;
    handleBackchannel(request: Request, ctx?: { waitUntil?: (promise: Promise<unknown>) => void }): Promise<Response>;
    handleProtectedResourceMetadata(
        request: Request,
        options?: { resource?: string; scopes?: string[]; dpopSigningAlgs?: DpopSigningAlg[]; cors?: boolean | string; cacheControl?: string; headers?: Record<string, string> }
    ): Promise<Response>;
    authenticateMcp(
        request: Request,
        options?: {
            resource?: string;
            resourceMetadataUrl?: string;
            workspaceId?: string | null;
            requiredScopes?: string | string[];
            roleScopes?: Record<string, readonly string[]>;
            resolveRole?: (claims: AccessClaims, request: Request) => string | null | Promise<string | null>;
            requireDpop?: boolean;
        }
    ): Promise<McpAuthContext>;
    mcpErrorResponse(error: unknown): Response;
    readWorkspaceSnapshot: null | ((workspaceId: string, request?: Request) => Promise<unknown>);
    syncWorkspace: null | ((workspaceId: string, options?: { finalClosed?: boolean; versionHint?: number; request?: Request }) => Promise<unknown>);
    handleWorkspaceEvent: null | ((claims: WorkspaceEventClaims, request?: Request) => Promise<unknown>);
    syncMembershipsForUser: null | ((sub: string, request?: Request) => Promise<{ synced: unknown[]; workspaces: StoredWorkspaceMembership[] }>);
    sweepWorkspaces: null | ((options?: { limit?: number; request?: Request }) => Promise<{ synced: number; failed: { workspaceId: string; code: string }[] }>);
    pruneExpired(now?: number): Promise<void>;
    handleRequest(request: Request, ctx?: { waitUntil?: (promise: Promise<unknown>) => void }): Promise<Response | null>;
}

export function createWorkerAuth(config: WorkerAuthConfig): WorkerAuth;
