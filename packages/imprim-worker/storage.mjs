// Pluggable storage adapters (Memory, Cloudflare D1, Cloudflare SQLite Durable Object) and SQL schemas.
import { WorkerAuthError } from './crypto.mjs';

export const DEFAULT_REPLAY_TTL_MS = 7 * 86400000;
export const DEFAULT_FENCE_TTL_MS = 7 * 86400000;
export const DEFAULT_DENIAL_TTL_MS = 86400000;

function validateTablePrefix(prefix) {
    if (typeof prefix !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(prefix)) {
        throw new WorkerAuthError(500, 'configuration', 'tablePrefix must match /^[a-z][a-z0-9_]{0,31}$/.');
    }
    return prefix;
}

export function buildSchemaSql(prefix = 'imprim_') {
    const p = validateTablePrefix(prefix);
    return `-- Imprim Worker adapter schema (compatible with Cloudflare D1 and SQLite Durable Objects)
CREATE TABLE IF NOT EXISTS ${p}login_tx (
  hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${p}login_tx_exp ON ${p}login_tx(expires_at);

CREATE TABLE IF NOT EXISTS ${p}sessions (
  hash TEXT PRIMARY KEY,
  sub TEXT NOT NULL,
  email TEXT NOT NULL,
  csrf_hash TEXT NOT NULL,
  sid TEXT,
  auth_time INTEGER,
  id_token_sealed TEXT,
  data_json TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${p}sessions_sub ON ${p}sessions(sub);
CREATE INDEX IF NOT EXISTS idx_${p}sessions_sid ON ${p}sessions(sid);
CREATE INDEX IF NOT EXISTS idx_${p}sessions_exp ON ${p}sessions(expires_at);

CREATE TABLE IF NOT EXISTS ${p}backchannel_events (
  jti TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${p}bc_exp ON ${p}backchannel_events(expires_at);

CREATE TABLE IF NOT EXISTS ${p}logout_sids (
  sid TEXT PRIMARY KEY,
  sub TEXT,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${p}logout_sids_exp ON ${p}logout_sids(expires_at);

CREATE TABLE IF NOT EXISTS ${p}logout_subjects (
  sub TEXT PRIMARY KEY,
  auth_time_cutoff INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${p}logout_subjects_exp ON ${p}logout_subjects(expires_at);

CREATE TABLE IF NOT EXISTS ${p}grant_denials (
  grant_id TEXT NOT NULL,
  sub TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (grant_id, sub, resource)
);
CREATE INDEX IF NOT EXISTS idx_${p}grant_denials_exp ON ${p}grant_denials(expires_at);

CREATE TABLE IF NOT EXISTS ${p}user_state (
  sub TEXT PRIMARY KEY,
  blocked INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  merged_into TEXT,
  profile_toe INTEGER NOT NULL DEFAULT 0,
  profile_refresh_pending INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ${p}dpop_proofs (
  hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${p}dpop_exp ON ${p}dpop_proofs(expires_at);

CREATE TABLE IF NOT EXISTS ${p}workspaces (
  workspace_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  products_json TEXT NOT NULL,
  version INTEGER NOT NULL,
  closed_at INTEGER,
  final_closed INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ${p}workspace_members (
  workspace_id TEXT NOT NULL,
  sub TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (workspace_id, sub)
);
CREATE INDEX IF NOT EXISTS idx_${p}wm_sub ON ${p}workspace_members(sub);
`;
}

export const D1_SCHEMA_SQL = buildSchemaSql('imprim_');
export const DO_SCHEMA_SQL = D1_SCHEMA_SQL;

function parseSessionRow(row) {
    if (!row) return null;
    return {
        hash: row.hash,
        sub: row.sub,
        email: row.email || null,
        csrfHash: row.csrf_hash,
        sid: row.sid ?? null,
        authTime: row.auth_time ?? null,
        idTokenSealed: row.id_token_sealed ?? null,
        data: row.data_json ? JSON.parse(row.data_json) : null,
        expiresAt: row.expires_at
    };
}

function parseUserStateRow(row) {
    if (!row) return null;
    return {
        sub: row.sub,
        blocked: Boolean(row.blocked),
        deleted: Boolean(row.deleted),
        mergedInto: row.merged_into ?? null,
        profileToe: row.profile_toe ?? 0,
        profileRefreshPending: Boolean(row.profile_refresh_pending),
        updatedAt: row.updated_at
    };
}

function parseWorkspaceRow(row) {
    if (!row) return null;
    return {
        workspaceId: row.workspace_id,
        name: row.name,
        kind: row.kind,
        status: row.status,
        products: JSON.parse(row.products_json || '[]'),
        version: row.version,
        closedAt: row.closed_at ?? null,
        finalClosed: Boolean(row.final_closed),
        syncedAt: row.synced_at
    };
}

export function createMemoryStorage() {
    const loginTx = new Map();
    const sessions = new Map();
    const events = new Map();
    const logoutSids = new Map();
    const logoutSubjects = new Map();
    const grantDenials = new Map();
    const userState = new Map();
    const dpopProofs = new Map();
    const workspaces = new Map();
    const workspaceMembers = new Map(); // workspaceId -> Map<sub, { sub, email, role }>

    const denialKey = (grantId, sub, resource) => `${grantId}\0${sub}\0${resource}`;
    const isUnavailable = sub => {
        const s = userState.get(sub);
        return Boolean(s && (s.blocked || s.deleted || s.mergedInto));
    };
    const fenced = (sub, sid, authTime, now) => {
        if (sid) {
            const exp = logoutSids.get(sid);
            if (exp && exp > now) return true;
        }
        const subj = logoutSubjects.get(sub);
        if (subj && subj.expiresAt > now && (authTime === null || authTime === undefined || authTime <= subj.cutoff)) return true;
        return false;
    };

    return {
        async putLoginTx(hash, expiresAt) {
            loginTx.set(hash, expiresAt);
        },
        async consumeLoginTx(hash, now = Date.now()) {
            const exp = loginTx.get(hash);
            if (!exp) return false;
            loginTx.delete(hash);
            return exp > now;
        },
        async createSession(record, now = Date.now()) {
            if (isUnavailable(record.sub) || fenced(record.sub, record.sid, record.authTime, now)) return false;
            sessions.set(record.hash, { ...record, email: record.email ?? null, data: record.data ? structuredClone(record.data) : null });
            return true;
        },
        async getSession(hash, now = Date.now()) {
            const row = sessions.get(hash);
            if (!row || row.expiresAt <= now) return null;
            if (isUnavailable(row.sub) || fenced(row.sub, row.sid, row.authTime, now)) return null;
            return { ...row, data: row.data ? structuredClone(row.data) : null };
        },
        async deleteSession(hash) {
            sessions.delete(hash);
        },
        async deleteSessionsBySid(sid) {
            for (const [k, s] of sessions) if (s.sid === sid) sessions.delete(k);
        },
        async deleteSessionsBySub(sub) {
            for (const [k, s] of sessions) if (s.sub === sub) sessions.delete(k);
        },
        async hasBackchannelEvent(jti) {
            return events.has(jti);
        },
        async recordBackchannelEvent(jti, kind, now, expiresAt) {
            if (events.has(jti)) return false;
            events.set(jti, { kind, receivedAt: now, expiresAt });
            return true;
        },
        async applyBackchannelEffect(event, { now = Date.now(), replayExpiresAt = now + DEFAULT_REPLAY_TTL_MS, fenceExpiresAt = now + DEFAULT_FENCE_TTL_MS, denialExpiresAt = now + DEFAULT_DENIAL_TTL_MS } = {}) {
            const { kind, claims } = event;
            if (events.has(claims.jti)) return { applied: false };
            events.set(claims.jti, { kind, receivedAt: now, expiresAt: replayExpiresAt });
            if (kind === 'revocation') {
                const k = denialKey(claims.grantId, claims.sub, claims.resource);
                grantDenials.set(k, Math.max(grantDenials.get(k) || 0, denialExpiresAt));
            } else if (kind === 'logout') {
                if (claims.sid) {
                    logoutSids.set(claims.sid, Math.max(logoutSids.get(claims.sid) || 0, fenceExpiresAt));
                    for (const [k, s] of sessions) if (s.sid === claims.sid) sessions.delete(k);
                } else if (claims.sub) {
                    const prev = logoutSubjects.get(claims.sub);
                    logoutSubjects.set(claims.sub, {
                        cutoff: Math.max(prev?.cutoff ?? 0, claims.iat),
                        expiresAt: Math.max(prev?.expiresAt ?? 0, fenceExpiresAt)
                    });
                    for (const [k, s] of sessions) if (s.sub === claims.sub) sessions.delete(k);
                }
            } else if (kind === 'user') {
                const prev = userState.get(claims.sub) || {
                    sub: claims.sub, blocked: false, deleted: false, mergedInto: null, profileToe: 0, profileRefreshPending: false, updatedAt: now
                };
                const next = { ...prev, updatedAt: now };
                const terminate = () => {
                    const f = logoutSubjects.get(claims.sub);
                    logoutSubjects.set(claims.sub, {
                        cutoff: Math.max(f?.cutoff ?? 0, claims.toe ?? claims.iat ?? Math.floor(now / 1000)),
                        expiresAt: Math.max(f?.expiresAt ?? 0, fenceExpiresAt)
                    });
                    for (const [k, s] of sessions) if (s.sub === claims.sub) sessions.delete(k);
                };
                if (claims.event === 'user-blocked') { next.blocked = true; terminate(); }
                else if (claims.event === 'user-unblocked') { next.blocked = false; }
                else if (claims.event === 'user-deleted') { next.deleted = true; terminate(); }
                else if (claims.event === 'user-merged') { next.mergedInto = claims.data?.into ?? null; terminate(); }
                else if (claims.event === 'mfa-reset') { terminate(); }
                else if (claims.event === 'user-updated') {
                    if ((claims.toe ?? 0) >= next.profileToe) {
                        next.profileToe = claims.toe ?? next.profileToe;
                        next.profileRefreshPending = true;
                    }
                }
                userState.set(claims.sub, next);
            }
            return { applied: true };
        },
        async clearProfileRefreshPending(sub, toe, now = Date.now()) {
            const cur = userState.get(sub);
            if (cur && cur.profileToe <= toe) {
                cur.profileRefreshPending = false;
                cur.updatedAt = now;
            }
        },
        async isGrantDenied(grantId, sub, resource, now = Date.now()) {
            const exp = grantDenials.get(denialKey(grantId, sub, resource));
            return Boolean(exp && exp > now);
        },
        async getUserState(sub) {
            const row = userState.get(sub);
            return row ? { ...row } : null;
        },
        async admitDpopProof(hash, expiresAt, now = Date.now()) {
            const cur = dpopProofs.get(hash);
            if (cur && cur > now) return false;
            dpopProofs.set(hash, expiresAt);
            return true;
        },
        async getWorkspace(workspaceId) {
            const row = workspaces.get(workspaceId);
            return row ? { ...row, products: row.products.slice() } : null;
        },
        async getWorkspaceMember(workspaceId, sub) {
            const m = workspaceMembers.get(workspaceId)?.get(sub);
            return m ? { ...m } : null;
        },
        async listWorkspaceMembers(workspaceId) {
            return [...(workspaceMembers.get(workspaceId)?.values() ?? [])].map(m => ({ ...m }));
        },
        async listWorkspacesForSub(sub) {
            const out = [];
            for (const [workspaceId, members] of workspaceMembers) {
                const m = members.get(sub);
                const ws = workspaces.get(workspaceId);
                if (m && ws) out.push({ ...ws, products: ws.products.slice(), role: m.role });
            }
            return out;
        },
        async listActiveWorkspaces(limit = 50) {
            return [...workspaces.values()]
                .filter(w => w.status === 'active' && w.closedAt === null)
                .sort((a, b) => a.syncedAt - b.syncedAt || a.workspaceId.localeCompare(b.workspaceId))
                .slice(0, limit)
                .map(w => ({ ...w, products: w.products.slice() }));
        },
        async saveWorkspaceSnapshot(snapshot) {
            const prev = workspaces.get(snapshot.workspaceId) || null;
            const allowSame = Boolean(snapshot.allowSameVersion);
            if (prev && (allowSame ? snapshot.version < prev.version : snapshot.version <= prev.version)) {
                return { updated: false, workspace: { ...prev, products: prev.products.slice() } };
            }
            const next = {
                workspaceId: snapshot.workspaceId,
                name: snapshot.name,
                kind: snapshot.kind,
                status: snapshot.status,
                products: snapshot.products.slice(),
                version: snapshot.version,
                closedAt: snapshot.closedAt ?? null,
                finalClosed: Boolean(prev?.finalClosed || snapshot.finalClosed),
                syncedAt: snapshot.syncedAt ?? Date.now()
            };
            workspaces.set(snapshot.workspaceId, next);
            const map = new Map();
            for (const m of snapshot.members || []) map.set(m.sub, { sub: m.sub, email: m.email, role: m.role });
            workspaceMembers.set(snapshot.workspaceId, map);
            return { updated: true, workspace: { ...next, products: next.products.slice() } };
        },
        async pruneExpired(now = Date.now()) {
            for (const [k, exp] of loginTx) if (exp <= now) loginTx.delete(k);
            for (const [k, s] of sessions) if (s.expiresAt <= now) sessions.delete(k);
            for (const [k, e] of events) if (e.expiresAt <= now) events.delete(k);
            for (const [k, exp] of logoutSids) if (exp <= now) logoutSids.delete(k);
            for (const [k, v] of logoutSubjects) if (v.expiresAt <= now) logoutSubjects.delete(k);
            for (const [k, exp] of grantDenials) if (exp <= now) grantDenials.delete(k);
            for (const [k, exp] of dpopProofs) if (exp <= now) dpopProofs.delete(k);
        }
    };
}

export function createD1Storage(db, { tablePrefix = 'imprim_' } = {}) {
    if (!db || typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
        throw new WorkerAuthError(500, 'configuration', 'A Cloudflare D1 database binding (prepare + batch) is required.');
    }
    const p = validateTablePrefix(tablePrefix);
    const t = name => `${p}${name}`;

    return {
        async putLoginTx(hash, expiresAt) {
            await db.prepare(`INSERT INTO ${t('login_tx')}(hash,expires_at) VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET expires_at=excluded.expires_at`)
                .bind(hash, expiresAt).run();
        },
        async consumeLoginTx(hash, now = Date.now()) {
            const row = await db.prepare(`DELETE FROM ${t('login_tx')} WHERE hash=? AND expires_at>? RETURNING hash`).bind(hash, now).first();
            return Boolean(row);
        },
        async createSession(record, now = Date.now()) {
            const sid = record.sid ?? null;
            const authTime = record.authTime ?? null;
            const dataJson = record.data ? JSON.stringify(record.data) : null;
            const res = await db.prepare(`INSERT INTO ${t('sessions')}(hash,sub,email,csrf_hash,sid,auth_time,id_token_sealed,data_json,expires_at)
                SELECT ?,?,?,?,?,?,?,?,?
                WHERE (? IS NULL OR NOT EXISTS(SELECT 1 FROM ${t('logout_sids')} WHERE sid=? AND expires_at>?))
                  AND NOT EXISTS(SELECT 1 FROM ${t('logout_subjects')} WHERE sub=? AND expires_at>? AND (? IS NULL OR auth_time_cutoff>=?))
                  AND NOT EXISTS(SELECT 1 FROM ${t('user_state')} WHERE sub=? AND (blocked=1 OR deleted=1 OR merged_into IS NOT NULL))`)
                .bind(
                    record.hash, record.sub, record.email ?? '', record.csrfHash, sid, authTime, record.idTokenSealed ?? null, dataJson, record.expiresAt,
                    sid, sid, now,
                    record.sub, now, authTime, authTime,
                    record.sub
                ).run();
            return (res?.meta?.changes ?? 0) === 1;
        },
        async getSession(hash, now = Date.now()) {
            const row = await db.prepare(`SELECT s.* FROM ${t('sessions')} s
                WHERE s.hash=? AND s.expires_at>?
                  AND (s.sid IS NULL OR NOT EXISTS(SELECT 1 FROM ${t('logout_sids')} ls WHERE ls.sid=s.sid AND ls.expires_at>?))
                  AND NOT EXISTS(SELECT 1 FROM ${t('logout_subjects')} lu WHERE lu.sub=s.sub AND lu.expires_at>? AND (s.auth_time IS NULL OR lu.auth_time_cutoff>=s.auth_time))
                  AND NOT EXISTS(SELECT 1 FROM ${t('user_state')} u WHERE u.sub=s.sub AND (u.blocked=1 OR u.deleted=1 OR u.merged_into IS NOT NULL))`)
                .bind(hash, now, now, now).first();
            return parseSessionRow(row);
        },
        async deleteSession(hash) {
            await db.prepare(`DELETE FROM ${t('sessions')} WHERE hash=?`).bind(hash).run();
        },
        async deleteSessionsBySid(sid) {
            await db.prepare(`DELETE FROM ${t('sessions')} WHERE sid=?`).bind(sid).run();
        },
        async deleteSessionsBySub(sub) {
            await db.prepare(`DELETE FROM ${t('sessions')} WHERE sub=?`).bind(sub).run();
        },
        async hasBackchannelEvent(jti) {
            const row = await db.prepare(`SELECT 1 FROM ${t('backchannel_events')} WHERE jti=?`).bind(jti).first();
            return Boolean(row);
        },
        async recordBackchannelEvent(jti, kind, now, expiresAt) {
            const deliveryId = crypto.randomUUID();
            const res = await db.prepare(`INSERT INTO ${t('backchannel_events')}(jti,delivery_id,kind,received_at,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(jti) DO NOTHING`)
                .bind(jti, deliveryId, kind, now, expiresAt).run();
            return (res?.meta?.changes ?? 0) === 1;
        },
        async applyBackchannelEffect(event, { now = Date.now(), replayExpiresAt = now + DEFAULT_REPLAY_TTL_MS, fenceExpiresAt = now + DEFAULT_FENCE_TTL_MS, denialExpiresAt = now + DEFAULT_DENIAL_TTL_MS } = {}) {
            const { kind, claims } = event;
            const deliveryId = crypto.randomUUID();
            const fresh = `EXISTS(SELECT 1 FROM ${t('backchannel_events')} WHERE jti=? AND delivery_id=?)`;
            const marker = [claims.jti, deliveryId];
            const stmts = [
                db.prepare(`INSERT INTO ${t('backchannel_events')}(jti,delivery_id,kind,received_at,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(jti) DO NOTHING`)
                    .bind(claims.jti, deliveryId, kind, now, replayExpiresAt)
            ];
            if (kind === 'revocation') {
                stmts.push(db.prepare(`INSERT INTO ${t('grant_denials')}(grant_id,sub,resource,expires_at)
                    SELECT ?,?,?,? WHERE ${fresh}
                    ON CONFLICT(grant_id,sub,resource) DO UPDATE SET expires_at=max(expires_at,excluded.expires_at)`)
                    .bind(claims.grantId, claims.sub, claims.resource, denialExpiresAt, ...marker));
            } else if (kind === 'logout') {
                if (claims.sid) {
                    stmts.push(
                        db.prepare(`INSERT INTO ${t('logout_sids')}(sid,sub,expires_at)
                            SELECT ?,?,? WHERE ${fresh}
                            ON CONFLICT(sid) DO UPDATE SET expires_at=max(expires_at,excluded.expires_at)`)
                            .bind(claims.sid, claims.sub ?? null, fenceExpiresAt, ...marker),
                        db.prepare(`DELETE FROM ${t('sessions')} WHERE sid=? AND ${fresh}`).bind(claims.sid, ...marker)
                    );
                } else if (claims.sub) {
                    stmts.push(
                        db.prepare(`INSERT INTO ${t('logout_subjects')}(sub,auth_time_cutoff,expires_at)
                            SELECT ?,?,? WHERE ${fresh}
                            ON CONFLICT(sub) DO UPDATE SET auth_time_cutoff=max(auth_time_cutoff,excluded.auth_time_cutoff), expires_at=max(expires_at,excluded.expires_at)`)
                            .bind(claims.sub, claims.iat, fenceExpiresAt, ...marker),
                        db.prepare(`DELETE FROM ${t('sessions')} WHERE sub=? AND ${fresh}`).bind(claims.sub, ...marker)
                    );
                }
            } else if (kind === 'user') {
                const ev = claims.event;
                const cutoff = claims.toe ?? claims.iat ?? Math.floor(now / 1000);
                const addTerminate = () => {
                    stmts.push(
                        db.prepare(`INSERT INTO ${t('logout_subjects')}(sub,auth_time_cutoff,expires_at)
                            SELECT ?,?,? WHERE ${fresh}
                            ON CONFLICT(sub) DO UPDATE SET auth_time_cutoff=max(auth_time_cutoff,excluded.auth_time_cutoff), expires_at=max(expires_at,excluded.expires_at)`)
                            .bind(claims.sub, cutoff, fenceExpiresAt, ...marker),
                        db.prepare(`DELETE FROM ${t('sessions')} WHERE sub=? AND ${fresh}`).bind(claims.sub, ...marker)
                    );
                };
                if (ev === 'user-blocked') {
                    stmts.push(db.prepare(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                        SELECT ?,1,0,NULL,0,0,? WHERE ${fresh}
                        ON CONFLICT(sub) DO UPDATE SET blocked=1, updated_at=excluded.updated_at`).bind(claims.sub, now, ...marker));
                    addTerminate();
                } else if (ev === 'user-unblocked') {
                    stmts.push(db.prepare(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                        SELECT ?,0,0,NULL,0,0,? WHERE ${fresh}
                        ON CONFLICT(sub) DO UPDATE SET blocked=0, updated_at=excluded.updated_at`).bind(claims.sub, now, ...marker));
                } else if (ev === 'user-deleted') {
                    stmts.push(db.prepare(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                        SELECT ?,0,1,NULL,0,0,? WHERE ${fresh}
                        ON CONFLICT(sub) DO UPDATE SET deleted=1, updated_at=excluded.updated_at`).bind(claims.sub, now, ...marker));
                    addTerminate();
                } else if (ev === 'user-merged') {
                    stmts.push(db.prepare(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                        SELECT ?,0,0,?,0,0,? WHERE ${fresh}
                        ON CONFLICT(sub) DO UPDATE SET merged_into=excluded.merged_into, updated_at=excluded.updated_at`)
                        .bind(claims.sub, claims.data?.into ?? null, now, ...marker));
                    addTerminate();
                } else if (ev === 'mfa-reset') {
                    addTerminate();
                } else if (ev === 'user-updated') {
                    const toe = claims.toe ?? 0;
                    stmts.push(db.prepare(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                        SELECT ?,0,0,NULL,?,1,? WHERE ${fresh}
                        ON CONFLICT(sub) DO UPDATE SET profile_toe=max(profile_toe,excluded.profile_toe),
                            profile_refresh_pending=CASE WHEN excluded.profile_toe>=profile_toe THEN 1 ELSE profile_refresh_pending END,
                            updated_at=excluded.updated_at`).bind(claims.sub, toe, now, ...marker));
                }
            }
            const results = await db.batch(stmts);
            const applied = (results[0]?.meta?.changes ?? 0) === 1;
            return { applied };
        },
        async clearProfileRefreshPending(sub, toe, now = Date.now()) {
            await db.prepare(`UPDATE ${t('user_state')} SET profile_refresh_pending=0, updated_at=? WHERE sub=? AND profile_toe<=?`)
                .bind(now, sub, toe).run();
        },
        async isGrantDenied(grantId, sub, resource, now = Date.now()) {
            const row = await db.prepare(`SELECT 1 FROM ${t('grant_denials')} WHERE grant_id=? AND sub=? AND resource=? AND expires_at>?`)
                .bind(grantId, sub, resource, now).first();
            return Boolean(row);
        },
        async getUserState(sub) {
            return parseUserStateRow(await db.prepare(`SELECT * FROM ${t('user_state')} WHERE sub=?`).bind(sub).first());
        },
        async admitDpopProof(hash, expiresAt, now = Date.now()) {
            const res = await db.prepare(`INSERT INTO ${t('dpop_proofs')}(hash,expires_at) VALUES(?,?)
                ON CONFLICT(hash) DO UPDATE SET expires_at=excluded.expires_at WHERE ${t('dpop_proofs')}.expires_at<=?`)
                .bind(hash, expiresAt, now).run();
            return (res?.meta?.changes ?? 0) === 1;
        },
        async getWorkspace(workspaceId) {
            return parseWorkspaceRow(await db.prepare(`SELECT * FROM ${t('workspaces')} WHERE workspace_id=?`).bind(workspaceId).first());
        },
        async getWorkspaceMember(workspaceId, sub) {
            const row = await db.prepare(`SELECT sub,email,role FROM ${t('workspace_members')} WHERE workspace_id=? AND sub=?`).bind(workspaceId, sub).first();
            return row ? { sub: row.sub, email: row.email, role: row.role } : null;
        },
        async listWorkspaceMembers(workspaceId) {
            const { results } = await db.prepare(`SELECT sub,email,role FROM ${t('workspace_members')} WHERE workspace_id=? ORDER BY sub ASC`).bind(workspaceId).all();
            return (results || []).map(row => ({ sub: row.sub, email: row.email, role: row.role }));
        },
        async listWorkspacesForSub(sub) {
            const { results } = await db.prepare(`SELECT w.*, m.role AS member_role FROM ${t('workspaces')} w
                JOIN ${t('workspace_members')} m ON m.workspace_id=w.workspace_id WHERE m.sub=?`).bind(sub).all();
            return (results || []).map(row => ({ ...parseWorkspaceRow(row), role: row.member_role }));
        },
        async listActiveWorkspaces(limit = 50) {
            const { results } = await db.prepare(`SELECT * FROM ${t('workspaces')} WHERE status='active' AND closed_at IS NULL ORDER BY synced_at ASC, workspace_id ASC LIMIT ?`)
                .bind(limit).all();
            return (results || []).map(parseWorkspaceRow);
        },
        async saveWorkspaceSnapshot(snapshot) {
            const syncedAt = snapshot.syncedAt ?? Date.now();
            const finalClosed = snapshot.finalClosed ? 1 : 0;
            const cmp = snapshot.allowSameVersion ? '<=' : '<';
            const guard = `EXISTS(SELECT 1 FROM ${t('workspaces')} WHERE workspace_id=? AND version=? AND synced_at=?)`;
            const stmts = [
                db.prepare(`INSERT INTO ${t('workspaces')}(workspace_id,name,kind,status,products_json,version,closed_at,final_closed,synced_at)
                    VALUES(?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(workspace_id) DO UPDATE SET
                        name=excluded.name, kind=excluded.kind, status=excluded.status,
                        products_json=excluded.products_json, version=excluded.version,
                        closed_at=excluded.closed_at, final_closed=max(final_closed,excluded.final_closed),
                        synced_at=excluded.synced_at
                    WHERE ${t('workspaces')}.version ${cmp} excluded.version`)
                    .bind(
                        snapshot.workspaceId, snapshot.name, snapshot.kind, snapshot.status,
                        JSON.stringify(snapshot.products || []), snapshot.version,
                        snapshot.closedAt ?? null, finalClosed, syncedAt
                    ),
                db.prepare(`DELETE FROM ${t('workspace_members')} WHERE workspace_id=? AND ${guard}`)
                    .bind(snapshot.workspaceId, snapshot.workspaceId, snapshot.version, syncedAt),
                ...(snapshot.members || []).map(m =>
                    db.prepare(`INSERT INTO ${t('workspace_members')}(workspace_id,sub,email,role) SELECT ?,?,?,? WHERE ${guard}`)
                        .bind(snapshot.workspaceId, m.sub, m.email, m.role, snapshot.workspaceId, snapshot.version, syncedAt)
                )
            ];
            const results = await db.batch(stmts);
            const updated = (results[0]?.meta?.changes ?? 0) === 1;
            const workspace = await this.getWorkspace(snapshot.workspaceId);
            return { updated, workspace };
        },
        async pruneExpired(now = Date.now()) {
            await db.batch([
                db.prepare(`DELETE FROM ${t('login_tx')} WHERE expires_at<=?`).bind(now),
                db.prepare(`DELETE FROM ${t('sessions')} WHERE expires_at<=?`).bind(now),
                db.prepare(`DELETE FROM ${t('backchannel_events')} WHERE expires_at<=?`).bind(now),
                db.prepare(`DELETE FROM ${t('logout_sids')} WHERE expires_at<=?`).bind(now),
                db.prepare(`DELETE FROM ${t('logout_subjects')} WHERE expires_at<=?`).bind(now),
                db.prepare(`DELETE FROM ${t('grant_denials')} WHERE expires_at<=?`).bind(now),
                db.prepare(`DELETE FROM ${t('dpop_proofs')} WHERE expires_at<=?`).bind(now)
            ]);
        }
    };
}

export function createDurableObjectStorage(sqlOrStorage, { tablePrefix = 'imprim_', initSchema = true } = {}) {
    const sql = sqlOrStorage && typeof sqlOrStorage.exec === 'function' ? sqlOrStorage : sqlOrStorage?.sql;
    if (!sql || typeof sql.exec !== 'function') {
        throw new WorkerAuthError(500, 'configuration', 'A Cloudflare Durable Object sql storage interface (sql.exec) is required.');
    }
    const txSync = typeof sqlOrStorage?.transactionSync === 'function'
        ? fn => sqlOrStorage.transactionSync(fn)
        : fn => fn();
    const p = validateTablePrefix(tablePrefix);
    const t = name => `${p}${name}`;

    if (initSchema) {
        const schema = buildSchemaSql(p);
        for (const rawStmt of schema.split(';')) {
            const stmt = rawStmt.replace(/^--.*$/gm, '').trim();
            if (stmt) sql.exec(stmt);
        }
    }

    const first = (query, ...args) => sql.exec(query, ...args).toArray()[0] ?? null;
    const all = (query, ...args) => sql.exec(query, ...args).toArray();
    const write = (query, ...args) => {
        const cursor = sql.exec(query, ...args);
        // Consume cursor if not already consumed so rowsWritten is accurate in workerd SQLite DOs.
        const rows = cursor.toArray();
        return { rows, rowsWritten: cursor.rowsWritten ?? rows.length };
    };

    return {
        async putLoginTx(hash, expiresAt) {
            write(`INSERT INTO ${t('login_tx')}(hash,expires_at) VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET expires_at=excluded.expires_at`, hash, expiresAt);
        },
        async consumeLoginTx(hash, now = Date.now()) {
            const { rows } = write(`DELETE FROM ${t('login_tx')} WHERE hash=? AND expires_at>? RETURNING hash`, hash, now);
            return rows.length > 0;
        },
        async createSession(record, now = Date.now()) {
            return txSync(() => {
                const sid = record.sid ?? null;
                const authTime = record.authTime ?? null;
                const dataJson = record.data ? JSON.stringify(record.data) : null;
                const { rows } = write(`INSERT INTO ${t('sessions')}(hash,sub,email,csrf_hash,sid,auth_time,id_token_sealed,data_json,expires_at)
                    SELECT ?,?,?,?,?,?,?,?,?
                    WHERE (? IS NULL OR NOT EXISTS(SELECT 1 FROM ${t('logout_sids')} WHERE sid=? AND expires_at>?))
                      AND NOT EXISTS(SELECT 1 FROM ${t('logout_subjects')} WHERE sub=? AND expires_at>? AND (? IS NULL OR auth_time_cutoff>=?))
                      AND NOT EXISTS(SELECT 1 FROM ${t('user_state')} WHERE sub=? AND (blocked=1 OR deleted=1 OR merged_into IS NOT NULL))
                    RETURNING hash`,
                    record.hash, record.sub, record.email ?? '', record.csrfHash, sid, authTime, record.idTokenSealed ?? null, dataJson, record.expiresAt,
                    sid, sid, now,
                    record.sub, now, authTime, authTime,
                    record.sub
                );
                return rows.length === 1;
            });
        },
        async getSession(hash, now = Date.now()) {
            return parseSessionRow(first(`SELECT s.* FROM ${t('sessions')} s
                WHERE s.hash=? AND s.expires_at>?
                  AND (s.sid IS NULL OR NOT EXISTS(SELECT 1 FROM ${t('logout_sids')} ls WHERE ls.sid=s.sid AND ls.expires_at>?))
                  AND NOT EXISTS(SELECT 1 FROM ${t('logout_subjects')} lu WHERE lu.sub=s.sub AND lu.expires_at>? AND (s.auth_time IS NULL OR lu.auth_time_cutoff>=s.auth_time))
                  AND NOT EXISTS(SELECT 1 FROM ${t('user_state')} u WHERE u.sub=s.sub AND (u.blocked=1 OR u.deleted=1 OR u.merged_into IS NOT NULL))`,
                hash, now, now, now
            ));
        },
        async deleteSession(hash) {
            write(`DELETE FROM ${t('sessions')} WHERE hash=?`, hash);
        },
        async deleteSessionsBySid(sid) {
            write(`DELETE FROM ${t('sessions')} WHERE sid=?`, sid);
        },
        async deleteSessionsBySub(sub) {
            write(`DELETE FROM ${t('sessions')} WHERE sub=?`, sub);
        },
        async hasBackchannelEvent(jti) {
            return Boolean(first(`SELECT 1 FROM ${t('backchannel_events')} WHERE jti=?`, jti));
        },
        async recordBackchannelEvent(jti, kind, now, expiresAt) {
            const { rows } = write(`INSERT INTO ${t('backchannel_events')}(jti,delivery_id,kind,received_at,expires_at)
                VALUES(?,?,?,?,?) ON CONFLICT(jti) DO NOTHING RETURNING jti`, jti, crypto.randomUUID(), kind, now, expiresAt);
            return rows.length === 1;
        },
        async applyBackchannelEffect(event, { now = Date.now(), replayExpiresAt = now + DEFAULT_REPLAY_TTL_MS, fenceExpiresAt = now + DEFAULT_FENCE_TTL_MS, denialExpiresAt = now + DEFAULT_DENIAL_TTL_MS } = {}) {
            const { kind, claims } = event;
            return txSync(() => {
                const inserted = write(`INSERT INTO ${t('backchannel_events')}(jti,delivery_id,kind,received_at,expires_at)
                    VALUES(?,?,?,?,?) ON CONFLICT(jti) DO NOTHING RETURNING jti`, claims.jti, crypto.randomUUID(), kind, now, replayExpiresAt);
                if (inserted.rows.length !== 1) return { applied: false };
                const terminate = cutoff => {
                    write(`INSERT INTO ${t('logout_subjects')}(sub,auth_time_cutoff,expires_at) VALUES(?,?,?)
                        ON CONFLICT(sub) DO UPDATE SET auth_time_cutoff=max(auth_time_cutoff,excluded.auth_time_cutoff), expires_at=max(expires_at,excluded.expires_at)`,
                        claims.sub, cutoff, fenceExpiresAt);
                    write(`DELETE FROM ${t('sessions')} WHERE sub=?`, claims.sub);
                };
                if (kind === 'revocation') {
                    write(`INSERT INTO ${t('grant_denials')}(grant_id,sub,resource,expires_at) VALUES(?,?,?,?)
                        ON CONFLICT(grant_id,sub,resource) DO UPDATE SET expires_at=max(expires_at,excluded.expires_at)`,
                        claims.grantId, claims.sub, claims.resource, denialExpiresAt);
                } else if (kind === 'logout') {
                    if (claims.sid) {
                        write(`INSERT INTO ${t('logout_sids')}(sid,sub,expires_at) VALUES(?,?,?)
                            ON CONFLICT(sid) DO UPDATE SET expires_at=max(expires_at,excluded.expires_at)`,
                            claims.sid, claims.sub ?? null, fenceExpiresAt);
                        write(`DELETE FROM ${t('sessions')} WHERE sid=?`, claims.sid);
                    } else if (claims.sub) {
                        terminate(claims.iat);
                    }
                } else if (kind === 'user') {
                    const ev = claims.event;
                    const cutoff = claims.toe ?? claims.iat ?? Math.floor(now / 1000);
                    if (ev === 'user-blocked') {
                        write(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                            VALUES(?,1,0,NULL,0,0,?) ON CONFLICT(sub) DO UPDATE SET blocked=1, updated_at=excluded.updated_at`, claims.sub, now);
                        terminate(cutoff);
                    } else if (ev === 'user-unblocked') {
                        write(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                            VALUES(?,0,0,NULL,0,0,?) ON CONFLICT(sub) DO UPDATE SET blocked=0, updated_at=excluded.updated_at`, claims.sub, now);
                    } else if (ev === 'user-deleted') {
                        write(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                            VALUES(?,0,1,NULL,0,0,?) ON CONFLICT(sub) DO UPDATE SET deleted=1, updated_at=excluded.updated_at`, claims.sub, now);
                        terminate(cutoff);
                    } else if (ev === 'user-merged') {
                        write(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                            VALUES(?,0,0,?,0,0,?) ON CONFLICT(sub) DO UPDATE SET merged_into=excluded.merged_into, updated_at=excluded.updated_at`,
                            claims.sub, claims.data?.into ?? null, now);
                        terminate(cutoff);
                    } else if (ev === 'mfa-reset') {
                        terminate(cutoff);
                    } else if (ev === 'user-updated') {
                        const toe = claims.toe ?? 0;
                        write(`INSERT INTO ${t('user_state')}(sub,blocked,deleted,merged_into,profile_toe,profile_refresh_pending,updated_at)
                            VALUES(?,0,0,NULL,?,1,?)
                            ON CONFLICT(sub) DO UPDATE SET profile_toe=max(profile_toe,excluded.profile_toe),
                                profile_refresh_pending=CASE WHEN excluded.profile_toe>=profile_toe THEN 1 ELSE profile_refresh_pending END,
                                updated_at=excluded.updated_at`, claims.sub, toe, now);
                    }
                }
                return { applied: true };
            });
        },
        async clearProfileRefreshPending(sub, toe, now = Date.now()) {
            write(`UPDATE ${t('user_state')} SET profile_refresh_pending=0, updated_at=? WHERE sub=? AND profile_toe<=?`, now, sub, toe);
        },
        async isGrantDenied(grantId, sub, resource, now = Date.now()) {
            return Boolean(first(`SELECT 1 FROM ${t('grant_denials')} WHERE grant_id=? AND sub=? AND resource=? AND expires_at>?`, grantId, sub, resource, now));
        },
        async getUserState(sub) {
            return parseUserStateRow(first(`SELECT * FROM ${t('user_state')} WHERE sub=?`, sub));
        },
        async admitDpopProof(hash, expiresAt, now = Date.now()) {
            const { rows } = write(`INSERT INTO ${t('dpop_proofs')}(hash,expires_at) VALUES(?,?)
                ON CONFLICT(hash) DO UPDATE SET expires_at=excluded.expires_at WHERE ${t('dpop_proofs')}.expires_at<=?
                RETURNING hash`, hash, expiresAt, now);
            return rows.length === 1;
        },
        async getWorkspace(workspaceId) {
            return parseWorkspaceRow(first(`SELECT * FROM ${t('workspaces')} WHERE workspace_id=?`, workspaceId));
        },
        async getWorkspaceMember(workspaceId, sub) {
            const row = first(`SELECT sub,email,role FROM ${t('workspace_members')} WHERE workspace_id=? AND sub=?`, workspaceId, sub);
            return row ? { sub: row.sub, email: row.email, role: row.role } : null;
        },
        async listWorkspaceMembers(workspaceId) {
            return all(`SELECT sub,email,role FROM ${t('workspace_members')} WHERE workspace_id=? ORDER BY sub ASC`, workspaceId)
                .map(row => ({ sub: row.sub, email: row.email, role: row.role }));
        },
        async listWorkspacesForSub(sub) {
            return all(`SELECT w.*, m.role AS member_role FROM ${t('workspaces')} w
                JOIN ${t('workspace_members')} m ON m.workspace_id=w.workspace_id WHERE m.sub=?`, sub)
                .map(row => ({ ...parseWorkspaceRow(row), role: row.member_role }));
        },
        async listActiveWorkspaces(limit = 50) {
            return all(`SELECT * FROM ${t('workspaces')} WHERE status='active' AND closed_at IS NULL ORDER BY synced_at ASC, workspace_id ASC LIMIT ?`, limit)
                .map(parseWorkspaceRow);
        },
        async saveWorkspaceSnapshot(snapshot) {
            return txSync(() => {
                const syncedAt = snapshot.syncedAt ?? Date.now();
                const finalClosed = snapshot.finalClosed ? 1 : 0;
                const cmp = snapshot.allowSameVersion ? '<=' : '<';
                const { rows } = write(`INSERT INTO ${t('workspaces')}(workspace_id,name,kind,status,products_json,version,closed_at,final_closed,synced_at)
                    VALUES(?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(workspace_id) DO UPDATE SET
                        name=excluded.name, kind=excluded.kind, status=excluded.status,
                        products_json=excluded.products_json, version=excluded.version,
                        closed_at=excluded.closed_at, final_closed=max(final_closed,excluded.final_closed),
                        synced_at=excluded.synced_at
                    WHERE ${t('workspaces')}.version ${cmp} excluded.version
                    RETURNING workspace_id`,
                    snapshot.workspaceId, snapshot.name, snapshot.kind, snapshot.status,
                    JSON.stringify(snapshot.products || []), snapshot.version,
                    snapshot.closedAt ?? null, finalClosed, syncedAt
                );
                const updated = rows.length === 1;
                if (updated) {
                    write(`DELETE FROM ${t('workspace_members')} WHERE workspace_id=?`, snapshot.workspaceId);
                    for (const m of snapshot.members || []) {
                        write(`INSERT INTO ${t('workspace_members')}(workspace_id,sub,email,role) VALUES(?,?,?,?)`,
                            snapshot.workspaceId, m.sub, m.email, m.role);
                    }
                }
                const workspace = parseWorkspaceRow(first(`SELECT * FROM ${t('workspaces')} WHERE workspace_id=?`, snapshot.workspaceId));
                return { updated, workspace };
            });
        },
        async pruneExpired(now = Date.now()) {
            txSync(() => {
                write(`DELETE FROM ${t('login_tx')} WHERE expires_at<=?`, now);
                write(`DELETE FROM ${t('sessions')} WHERE expires_at<=?`, now);
                write(`DELETE FROM ${t('backchannel_events')} WHERE expires_at<=?`, now);
                write(`DELETE FROM ${t('logout_sids')} WHERE expires_at<=?`, now);
                write(`DELETE FROM ${t('logout_subjects')} WHERE expires_at<=?`, now);
                write(`DELETE FROM ${t('grant_denials')} WHERE expires_at<=?`, now);
                write(`DELETE FROM ${t('dpop_proofs')} WHERE expires_at<=?`, now);
            });
        }
    };
}
