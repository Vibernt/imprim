// Shared and personal workspace membership sync helper with full-snapshot version-gap recovery.
import { WorkerAuthError, isIdentityError } from './crypto.mjs';

const VALID_ROLES = new Set(['owner', 'admin', 'member', 'viewer']);
const VALID_KINDS = new Set(['team', 'personal']);
const VALID_STATUSES = new Set(['active', 'closed']);

export function createWorkspaceSync({
    getClient,
    storage,
    product,
    allowedKinds = ['team', 'personal'],
    pageSize = 200,
    onWorkspaceSynced,
    onWorkspaceClosed,
    registerResource,
    now = Date.now
}) {
    const kindSet = new Set(allowedKinds.filter(k => VALID_KINDS.has(k)));
    if (!kindSet.size) {
        throw new WorkerAuthError(500, 'configuration', 'allowedKinds must include at least one of "team" or "personal".');
    }

    function validateMembers(rawMembers) {
        if (!Array.isArray(rawMembers)) {
            throw new WorkerAuthError(503, 'workspace_sync_invalid', 'Invalid workspace members page.');
        }
        const accepted = [];
        const seenSubs = new Set();
        let skipped = 0;
        for (const m of rawMembers) {
            if (!m || typeof m.sub !== 'string' || !m.sub.trim() || m.sub.length > 128 ||
                typeof m.email !== 'string' || m.email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.email) ||
                !VALID_ROLES.has(m.role) || seenSubs.has(m.sub)) {
                skipped++;
                continue;
            }
            seenSubs.add(m.sub);
            accepted.push({ sub: m.sub, email: m.email.toLowerCase(), role: m.role });
        }
        return { members: accepted, skipped };
    }

    async function readWorkspaceSnapshot(workspaceId, request) {
        const client = await getClient(request);
        let workspace;
        try {
            workspace = await client.workspace(workspaceId);
        } catch (error) {
            if (isIdentityError(error) && error.code === 'not_found') {
                return { missing: true };
            }
            throw new WorkerAuthError(503, 'identity_unavailable', 'Could not fetch workspace metadata.', { details: error?.code ?? null });
        }

        if (!workspace || workspace.workspace_id !== workspaceId ||
            !VALID_KINDS.has(workspace.kind) || !VALID_STATUSES.has(workspace.status) ||
            !Number.isSafeInteger(workspace.version) || workspace.version < 1 ||
            typeof workspace.name !== 'string' || !workspace.name.trim() || workspace.name.length > 160 ||
            !Array.isArray(workspace.products)) {
            throw new WorkerAuthError(503, 'workspace_sync_invalid', 'Invalid workspace snapshot from identity provider.');
        }

        if (!kindSet.has(workspace.kind)) {
            return { ignored: true, reason: 'disallowed_kind', workspace };
        }
        if (product && !workspace.products.includes(product)) {
            // Product was removed from this workspace: treat as closure for this app.
            return { missing: true, workspace };
        }

        const allRawMembers = [];
        const seenCursors = new Set();
        let cursor;
        do {
            let page;
            try {
                page = await client.workspaceMembers(workspaceId, { limit: pageSize, ...(cursor ? { cursor } : {}) });
            } catch (error) {
                if (isIdentityError(error) && error.code === 'not_found') return { missing: true };
                throw new WorkerAuthError(503, 'identity_unavailable', 'Could not fetch workspace members.', { details: error?.code ?? null });
            }
            if (!page || page.version !== workspace.version || !Array.isArray(page.members)) {
                throw new WorkerAuthError(503, 'workspace_version_conflict', 'Workspace version changed during pagination. Retry full snapshot.');
            }
            allRawMembers.push(...page.members);
            cursor = page.next_cursor ?? null;
            if (cursor !== null) {
                if (typeof cursor !== 'string' || seenCursors.has(cursor)) {
                    throw new WorkerAuthError(503, 'workspace_sync_invalid', 'Invalid or looping pagination cursor.');
                }
                seenCursors.add(cursor);
            }
        } while (cursor);

        const { members, skipped } = validateMembers(allRawMembers);
        return { missing: false, workspace, members, skipped };
    }

    async function syncWorkspace(workspaceId, { finalClosed = false, versionHint, request } = {}) {
        const previous = await storage.getWorkspace(workspaceId);
        const effectiveFinalClosed = Boolean(finalClosed || previous?.finalClosed);
        const snapshot = await readWorkspaceSnapshot(workspaceId, request);

        if (snapshot.ignored) {
            return { skipped: true, reason: snapshot.reason, workspace: previous };
        }

        const ts = now();
        if (snapshot.missing) {
            if (!previous) {
                if (!effectiveFinalClosed) return { missing: true, updated: false, workspace: null };
                const version = snapshot.workspace?.version
                    ?? (Number.isSafeInteger(versionHint) && versionHint >= 1 ? versionHint : 1);
                const saved = await storage.saveWorkspaceSnapshot({
                    workspaceId,
                    name: snapshot.workspace?.name || '',
                    kind: snapshot.workspace?.kind || 'team',
                    status: 'closed',
                    products: [],
                    version,
                    closedAt: ts,
                    finalClosed: true,
                    syncedAt: ts,
                    members: [],
                    allowSameVersion: true
                });
                if (typeof onWorkspaceClosed === 'function') {
                    await onWorkspaceClosed(workspaceId, { missing: true, finalClosed: true, previous: null, workspace: saved.workspace });
                }
                return { closed: true, missing: true, updated: saved.updated, workspace: saved.workspace };
            }
            const version = snapshot.workspace?.version && snapshot.workspace.version >= previous.version
                ? snapshot.workspace.version
                : previous.version;
            const saved = await storage.saveWorkspaceSnapshot({
                workspaceId,
                name: snapshot.workspace?.name || previous.name,
                kind: snapshot.workspace?.kind || previous.kind,
                status: 'closed',
                products: snapshot.workspace?.products || [],
                version,
                closedAt: previous.closedAt ?? ts,
                finalClosed: effectiveFinalClosed,
                syncedAt: ts,
                members: [],
                allowSameVersion: true
            });
            if (typeof onWorkspaceClosed === 'function') {
                await onWorkspaceClosed(workspaceId, { missing: true, finalClosed: effectiveFinalClosed, previous, workspace: saved.workspace });
            }
            return { closed: true, missing: true, updated: saved.updated, workspace: saved.workspace };
        }

        const ws = snapshot.workspace;
        const isClosed = ws.status === 'closed' || effectiveFinalClosed;
        const reopened = Boolean(previous && previous.status === 'closed' && !previous.finalClosed && !effectiveFinalClosed && ws.status === 'active' && ws.version >= previous.version);
        const allowSameVersion = reopened || (isClosed && Boolean(previous && ws.version === previous.version && previous.status !== 'closed'));

        const saved = await storage.saveWorkspaceSnapshot({
            workspaceId: ws.workspace_id,
            name: ws.name.trim(),
            kind: ws.kind,
            status: isClosed ? 'closed' : 'active',
            products: ws.products,
            version: ws.version,
            closedAt: isClosed ? (previous?.closedAt ?? ts) : null,
            finalClosed: isClosed && (ws.status === 'closed' || effectiveFinalClosed),
            syncedAt: ts,
            members: isClosed ? [] : snapshot.members,
            allowSameVersion
        });

        if (saved.updated) {
            if (isClosed && typeof onWorkspaceClosed === 'function') {
                await onWorkspaceClosed(workspaceId, { missing: false, finalClosed: saved.workspace.finalClosed, previous, workspace: saved.workspace });
            }
            if (typeof onWorkspaceSynced === 'function') {
                await onWorkspaceSynced({ workspace: saved.workspace, members: isClosed ? [] : snapshot.members, skipped: snapshot.skipped }, { previous, reopened });
            }
        }

        // Best-effort agent resource registration: membership sync has already committed.
        let resourceRegistered = null;
        if (!isClosed && typeof registerResource === 'function') {
            try {
                const info = await registerResource(saved.workspace);
                if (info && info.resource) {
                    const client = await getClient(request);
                    await client.registerWorkspaceResource(workspaceId, info.resource, info.name ? { name: info.name } : undefined);
                    resourceRegistered = true;
                }
            } catch {
                resourceRegistered = false;
            }
        }

        return {
            synced: true,
            updated: saved.updated,
            reopened,
            closed: isClosed,
            skippedMembers: snapshot.skipped,
            ...(resourceRegistered !== null ? { resourceRegistered } : {}),
            workspace: saved.workspace
        };
    }

    async function handleWorkspaceEvent(claims, request) {
        if (!claims || typeof claims.workspaceId !== 'string' || !Number.isSafeInteger(claims.version)) {
            throw new WorkerAuthError(400, 'invalid_workspace_event', 'Workspace event requires workspaceId and integer version.');
        }
        const local = await storage.getWorkspace(claims.workspaceId);
        const isCloseEvent = claims.event === 'workspace-closed';
        if (local && claims.version <= local.version && !(isCloseEvent && !local.finalClosed)) {
            return { skipped: true, reason: 'stale_version', workspace: local };
        }
        // Any version advance (including gaps like v1 -> v5) fetches a full consistent snapshot.
        return syncWorkspace(claims.workspaceId, { finalClosed: isCloseEvent, versionHint: claims.version, request });
    }

    async function syncMembershipsForUser(sub, request) {
        const client = await getClient(request);
        let listed;
        try {
            listed = (await client.memberships(sub))?.memberships;
        } catch (error) {
            throw new WorkerAuthError(503, 'identity_unavailable', 'Could not read workspace memberships.', { details: error?.code ?? null });
        }
        if (!Array.isArray(listed)) {
            throw new WorkerAuthError(503, 'workspace_sync_invalid', 'Invalid memberships response.');
        }

        const remoteIds = new Set();
        const synced = [];
        for (const m of listed) {
            if (!m || typeof m.workspace_id !== 'string' || !Number.isSafeInteger(m.version)) {
                throw new WorkerAuthError(503, 'workspace_sync_invalid', 'Malformed membership entry.');
            }
            if (!kindSet.has(m.kind)) continue;
            if (product && (!Array.isArray(m.products) || !m.products.includes(product))) continue;
            remoteIds.add(m.workspace_id);

            const local = await storage.getWorkspace(m.workspace_id);
            const needsSync = !local || m.version > local.version || (local.status === 'closed' && !local.finalClosed);
            if (needsSync) {
                synced.push(await syncWorkspace(m.workspace_id, { request }));
            }
        }

        // Reconcile lost removal events: if local storage still lists a membership absent from Imprim, resync it now.
        const localWorkspaces = await storage.listWorkspacesForSub(sub);
        for (const local of localWorkspaces) {
            if (!remoteIds.has(local.workspaceId) && !local.finalClosed) {
                synced.push(await syncWorkspace(local.workspaceId, { request }));
            }
        }

        return {
            synced,
            workspaces: await storage.listWorkspacesForSub(sub)
        };
    }

    async function sweepWorkspaces({ limit = 20, request } = {}) {
        const active = await storage.listActiveWorkspaces(limit);
        let synced = 0;
        const failed = [];
        for (const ws of active) {
            try {
                await syncWorkspace(ws.workspaceId, { request });
                synced++;
            } catch (error) {
                failed.push({ workspaceId: ws.workspaceId, code: error?.code || 'sync_failed' });
            }
        }
        return { synced, failed };
    }

    return {
        readWorkspaceSnapshot,
        syncWorkspace,
        handleWorkspaceEvent,
        syncMembershipsForUser,
        sweepWorkspaces
    };
}
