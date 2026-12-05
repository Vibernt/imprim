// Unit, negative, and multi-backend storage parity tests (Memory, Cloudflare D1, Cloudflare SQLite DO) + shared/personal workspace sync.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
    createWorkerAuth, createMemoryStorage, createD1Storage, createDurableObjectStorage, D1_SCHEMA_SQL
} from '../packages/imprim-worker/index.mjs';

const APP_ORIGIN = 'https://app.example';

function makeD1Shim() {
    const db = new DatabaseSync(':memory:');
    db.exec(D1_SCHEMA_SQL);
    const shape = row => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Array.from(v) : v]));
    const statement = (sql, args = []) => ({
        bind(...values) { return statement(sql, values); },
        async first() { return shape(db.prepare(sql).get(...args)) || null; },
        async all() { return { results: db.prepare(sql).all(...args).map(shape) }; },
        async run() { return { success: true, meta: { changes: db.prepare(sql).run(...args).changes } }; },
        batched() {
            const results = db.prepare(sql).all(...args);
            return { success: true, results, meta: { changes: db.prepare('SELECT changes() AS n').get().n } };
        }
    });
    return {
        db,
        prepare: statement,
        async batch(list) {
            db.exec('BEGIN');
            try {
                const out = [];
                for (const s of list) out.push(s.batched());
                db.exec('COMMIT');
                return out;
            } catch (error) { db.exec('ROLLBACK'); throw error; }
        }
    };
}

function makeDoSqlShim() {
    const db = new DatabaseSync(':memory:');
    const sql = {
        exec(query, ...args) {
            const stmt = db.prepare(query);
            const hasReturn = /^\s*(?:SELECT|WITH)\b|\bRETURNING\b/i.test(query);
            if (hasReturn) {
                const rows = stmt.all(...args);
                return { toArray: () => rows, rowsWritten: rows.length };
            }
            const res = stmt.run(...args);
            return { toArray: () => [], rowsWritten: res.changes };
        }
    };
    const transactionSync = fn => {
        db.exec('BEGIN');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
    };
    return { db, sql, transactionSync };
}

for (const [name, factory] of [
    ['Memory', () => createMemoryStorage()],
    ['D1 (SQLite)', () => createD1Storage(makeD1Shim())],
    ['Durable Object (SQLite)', () => createDurableObjectStorage(makeDoSqlShim())]
]) {
    test(`imprim-worker storage parity (${name}): login tx, sessions, fences, backchannel replay, DPoP, workspaces, prune`, async () => {
        const storage = factory();
        const now = Date.now();

        // Login tx single-use
        await storage.putLoginTx('tx1', now + 60000);
        assert.equal(await storage.consumeLoginTx('tx1', now), true);
        assert.equal(await storage.consumeLoginTx('tx1', now), false);
        await storage.putLoginTx('tx-exp', now - 1);
        assert.equal(await storage.consumeLoginTx('tx-exp', now), false);

        // Session create/get/delete (including zero-PII email: null parity across Memory, D1, and DO)
        assert.equal(await storage.createSession({
            hash: 's1', sub: 'u1', email: 'u1@example.com', csrfHash: 'c1', sid: 'sid1', authTime: 1000, expiresAt: now + 60000, data: { x: 1 }
        }, now), true);
        const loaded = await storage.getSession('s1', now);
        assert.equal(loaded.sub, 'u1');
        assert.deepEqual(loaded.data, { x: 1 });
        assert.equal(await storage.createSession({
            hash: 's-no-email', sub: 'u_anon', email: null, csrfHash: 'c-anon', sid: null, authTime: 1000, expiresAt: now + 60000
        }, now), true);
        const loadedAnon = await storage.getSession('s-no-email', now);
        assert.equal(loadedAnon.sub, 'u_anon');
        assert.equal(loadedAnon.email, null);

        // Backchannel logout sid atomicity & duplicate jti
        const ev1 = await storage.applyBackchannelEffect({ kind: 'logout', claims: { sid: 'sid1', jti: 'j1', iat: 1050 } }, { now });
        assert.equal(ev1.applied, true);
        const ev1Dup = await storage.applyBackchannelEffect({ kind: 'logout', claims: { sid: 'sid1', jti: 'j1', iat: 1050 } }, { now });
        assert.equal(ev1Dup.applied, false);
        assert.equal(await storage.getSession('s1', now), null);
        assert.equal(await storage.createSession({
            hash: 's2', sub: 'u1', email: 'u1@example.com', csrfHash: 'c2', sid: 'sid1', authTime: 1060, expiresAt: now + 60000
        }, now), false, 'fenced sid refuses new session');

        // Backchannel revocation & grant denial
        const rev = await storage.applyBackchannelEffect({
            kind: 'revocation', claims: { grantId: 'g1', sub: 'u1', resource: 'https://app.example/w/a/mcp', jti: 'j2', iat: 1060 }
        }, { now });
        assert.equal(rev.applied, true);
        assert.equal(await storage.isGrantDenied('g1', 'u1', 'https://app.example/w/a/mcp', now), true);

        // User state transitions
        await storage.applyBackchannelEffect({ kind: 'user', claims: { sub: 'u2', event: 'user-blocked', jti: 'j3', toe: 100, iat: 100, data: {} } }, { now });
        assert.equal((await storage.getUserState('u2')).blocked, true);
        assert.equal(await storage.createSession({
            hash: 's-blocked', sub: 'u2', email: 'u2@example.com', csrfHash: 'cb', sid: 'sidb', authTime: 200, expiresAt: now + 60000
        }, now), false);

        // DPoP proof replay + expired re-admission
        assert.equal(await storage.admitDpopProof('dp1', now + 5000, now), true);
        assert.equal(await storage.admitDpopProof('dp1', now + 5000, now + 100), false);
        assert.equal(await storage.admitDpopProof('dp1', now + 10000, now + 6000), true);

        // Workspace snapshot version guard
        const w1 = await storage.saveWorkspaceSnapshot({
            workspaceId: 'ws_1', name: 'Alpha', kind: 'team', status: 'active', products: ['app'], version: 2,
            members: [{ sub: 'u1', email: 'u1@example.com', role: 'owner' }], syncedAt: now
        });
        assert.equal(w1.updated, true);
        const stale = await storage.saveWorkspaceSnapshot({
            workspaceId: 'ws_1', name: 'Stale', kind: 'team', status: 'active', products: ['app'], version: 1,
            members: [], syncedAt: now + 1
        });
        assert.equal(stale.updated, false);
        assert.equal((await storage.getWorkspace('ws_1')).name, 'Alpha');
        assert.equal((await storage.getWorkspaceMember('ws_1', 'u1')).role, 'owner');
        assert.equal((await storage.listWorkspacesForSub('u1')).length, 1);

        // Prune expired entries
        await storage.pruneExpired(now + 10 * 86400000);
        assert.equal(await storage.isGrantDenied('g1', 'u1', 'https://app.example/w/a/mcp', now + 10 * 86400000), false);
    });
}

test('imprim-worker workspace sync: personal + team workspaces, version gaps, mid-pagination conflict, close/reopen, and lost removals', async () => {
    const storage = createDurableObjectStorage(makeDoSqlShim());
    const remoteWorkspaces = new Map([
        ['ws_team', {
            workspace_id: 'ws_team', name: 'Core Team', kind: 'team', status: 'active', products: ['demo'], version: 1,
            members: [
                { sub: 'u_owner', email: 'Owner@Example.COM', role: 'owner' },
                { sub: 'u_member', email: 'member@example.com', role: 'member' }
            ]
        }],
        ['ws_personal', {
            workspace_id: 'ws_personal', name: 'Personal Space', kind: 'personal', status: 'active', products: ['demo'], version: 1,
            members: [{ sub: 'u_owner', email: 'owner@example.com', role: 'owner' }]
        }]
    ]);
    let paginateVersionBump = false;
    let cursorLoop = false;
    let registered = [];

    const mockClient = {
        async workspace(id) {
            const ws = remoteWorkspaces.get(id);
            if (!ws) throw Object.assign(new Error('not found'), { name: 'IdentityError', code: 'not_found' });
            return { workspace_id: ws.workspace_id, name: ws.name, kind: ws.kind, status: ws.status, products: ws.products, version: ws.version };
        },
        async workspaceMembers(id, { cursor } = {}) {
            const ws = remoteWorkspaces.get(id);
            if (!ws) throw Object.assign(new Error('not found'), { name: 'IdentityError', code: 'not_found' });
            if (cursorLoop) return { members: ws.members, next_cursor: 'loop-1', version: ws.version };
            if (!cursor && ws.members.length > 1) {
                return { members: [ws.members[0]], next_cursor: 'p2', version: ws.version };
            }
            if (cursor === 'p2') {
                return { members: ws.members.slice(1), next_cursor: null, version: paginateVersionBump ? ws.version + 1 : ws.version };
            }
            return { members: ws.members, next_cursor: null, version: ws.version };
        },
        async memberships(sub) {
            const out = [];
            for (const ws of remoteWorkspaces.values()) {
                const m = ws.members.find(x => x.sub === sub);
                if (m && ws.status === 'active') {
                    out.push({ workspace_id: ws.workspace_id, name: ws.name, kind: ws.kind, products: ws.products, version: ws.version, role: m.role });
                }
            }
            return { memberships: out };
        },
        async registerWorkspaceResource(id, res, opts) {
            registered.push({ id, res, name: opts?.name });
        },
        async verifyBackchannel(form) {
            return JSON.parse(form.get('workspace_token'));
        }
    };

    const closedEvents = [];
    const auth = createWorkerAuth({
        client: mockClient,
        origin: APP_ORIGIN,
        storage,
        workspaces: {
            product: 'demo',
            allowedKinds: ['team', 'personal'],
            onWorkspaceClosed: (id, meta) => closedEvents.push({ id, ...meta }),
            registerResource: ws => ({ resource: `${APP_ORIGIN}/w/${ws.workspaceId}/mcp`, name: ws.name })
        }
    });

    // 1. Sync memberships for u_owner pulls both team (paginated!) and personal workspaces
    const initial = await auth.syncMembershipsForUser('u_owner');
    assert.equal(initial.workspaces.length, 2);
    assert.equal((await storage.getWorkspaceMember('ws_team', 'u_owner')).email, 'owner@example.com');
    assert.equal((await storage.getWorkspaceMember('ws_team', 'u_member')).role, 'member');
    assert.equal((await storage.getWorkspace('ws_personal')).kind, 'personal');
    assert.equal(registered.length, 2);

    // 2. Version gap (v1 -> v5 via backchannel webhook): fetches complete consistent v5 snapshot
    remoteWorkspaces.get('ws_team').version = 5;
    remoteWorkspaces.get('ws_team').name = 'Core Team v5';
    remoteWorkspaces.get('ws_team').members = [
        { sub: 'u_owner', email: 'owner@example.com', role: 'owner' },
        { sub: 'u_member', email: 'member@example.com', role: 'admin' },
        { sub: 'u_new', email: 'new@example.com', role: 'viewer' }
    ];
    const gapEvent = { kind: 'workspace', claims: { event: 'workspace-role-changed', workspaceId: 'ws_team', sub: 'u_member', version: 5, jti: 'ws-jti-5', payload: { workspace_id: 'ws_team', version: 5 } } };
    const bcRes = await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ workspace_token: JSON.stringify(gapEvent) }).toString()
    }));
    assert.equal(bcRes.status, 204);
    assert.equal((await storage.getWorkspace('ws_team')).version, 5);
    assert.equal((await storage.getWorkspaceMember('ws_team', 'u_member')).role, 'admin');
    assert.equal((await storage.getWorkspaceMember('ws_team', 'u_new')).role, 'viewer');

    // 3. Stale out-of-order event (v3 < v5) is skipped without regressing
    const staleRes = await auth.handleWorkspaceEvent({ event: 'workspace-updated', workspaceId: 'ws_team', version: 3, jti: 'ws-jti-3' });
    assert.equal(staleRes.skipped, true);
    assert.equal((await storage.getWorkspace('ws_team')).version, 5);

    // 4. Mid-pagination version conflict -> 503 workspace_version_conflict (jti NOT recorded, so retry works!)
    remoteWorkspaces.get('ws_team').version = 6;
    paginateVersionBump = true;
    const conflictEvent = { kind: 'workspace', claims: { event: 'workspace-updated', workspaceId: 'ws_team', version: 6, jti: 'ws-jti-6', payload: { workspace_id: 'ws_team', version: 6 } } };
    const conflictRes = await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ workspace_token: JSON.stringify(conflictEvent) }).toString()
    }));
    assert.equal(conflictRes.status, 503);
    assert.equal(await storage.hasBackchannelEvent('ws-jti-6'), false, 'failed workspace event is NOT marked processed');
    assert.equal((await storage.getWorkspace('ws_team')).version, 5, 'local version unchanged on torn snapshot');

    // Retry after pagination stabilizes succeeds!
    paginateVersionBump = false;
    const retryRes = await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ workspace_token: JSON.stringify(conflictEvent) }).toString()
    }));
    assert.equal(retryRes.status, 204);
    assert.equal((await storage.getWorkspace('ws_team')).version, 6);

    // 5. Cursor loop detection -> 503
    cursorLoop = true;
    await assert.rejects(() => auth.syncWorkspace('ws_team'), err => err.status === 503 && err.code === 'workspace_sync_invalid');
    cursorLoop = false;

    // 6. Product removed from workspace -> local workspace closed & members cleared, then reopened when product restored
    remoteWorkspaces.get('ws_team').version = 7;
    remoteWorkspaces.get('ws_team').products = [];
    const removedRes = await auth.syncWorkspace('ws_team');
    assert.equal(removedRes.closed, true);
    assert.equal((await storage.getWorkspace('ws_team')).status, 'closed');
    assert.equal((await storage.listWorkspaceMembers('ws_team')).length, 0);

    remoteWorkspaces.get('ws_team').version = 8;
    remoteWorkspaces.get('ws_team').products = ['demo'];
    const reopenedRes = await auth.syncWorkspace('ws_team');
    assert.equal(reopenedRes.reopened, true);
    assert.equal((await storage.getWorkspace('ws_team')).status, 'active');

    // 7. Lost removal reconciliation during syncMembershipsForUser
    remoteWorkspaces.get('ws_team').version = 9;
    remoteWorkspaces.get('ws_team').members = [{ sub: 'u_owner', email: 'owner@example.com', role: 'owner' }];
    const afterRemoval = await auth.syncMembershipsForUser('u_member');
    assert.equal(afterRemoval.workspaces.length, 0);
    assert.equal(await storage.getWorkspaceMember('ws_team', 'u_member'), null);

    // 8. Permanent workspace-closed prevents reopen
    remoteWorkspaces.get('ws_team').version = 10;
    remoteWorkspaces.get('ws_team').status = 'closed';
    await auth.handleWorkspaceEvent({ event: 'workspace-closed', workspaceId: 'ws_team', version: 10, jti: 'ws-jti-10' });
    assert.equal((await storage.getWorkspace('ws_team')).finalClosed, true);
    assert.ok(closedEvents.some(e => e.id === 'ws_team' && e.finalClosed === true));

    // 8b. Permanent workspace-closed arriving for an UNSYNCED workspace whose upstream returns 404 writes a closed tombstone (0.2.0)
    const unsyncedCloseRes = await auth.handleBackchannel(new Request(`${APP_ORIGIN}/auth/imprim/backchannel`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            workspace_token: JSON.stringify({
                kind: 'workspace',
                claims: { event: 'workspace-closed', workspaceId: 'ws_never_seen', version: 4, jti: 'ws-jti-tombstone' }
            })
        }).toString()
    }));
    assert.equal(unsyncedCloseRes.status, 204);
    const tombstone = await storage.getWorkspace('ws_never_seen');
    assert.ok(tombstone, 'tombstone written for unsynced closed workspace');
    assert.equal(tombstone.status, 'closed');
    assert.equal(tombstone.finalClosed, true);
    assert.equal(tombstone.version, 4);
    assert.ok(closedEvents.some(e => e.id === 'ws_never_seen' && e.missing === true && e.finalClosed === true));

    // 9. Periodic sweep reconciles active workspaces
    const sweep = await auth.sweepWorkspaces();
    assert.equal(sweep.synced, 1); // ws_personal is still active
    assert.equal(sweep.failed.length, 0);
});
