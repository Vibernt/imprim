import { appSessionLifetimeMs } from '../oidc/app-sessions.mjs';
import { logoutStatements } from '../oidc/backchannel.mjs';
import { realmId } from '../realms/realm.mjs';
import { reachesProductSql } from './access.mjs';

function bulkAccessTeardown(env, lostSql, lostArgs, now) {
    return [
        env.DB.prepare(`WITH lost(user_id,client_id) AS (${lostSql})
            INSERT INTO logout_outbox(id,client_id,user_id,sid,uri,created)
            SELECT lower(hex(randomblob(16))),a.client_id,a.user_id,
                CASE WHEN count(*)=1 THEN min(a.sid) ELSE NULL END,c.backchannel_uri,?
            FROM app_sessions a
            JOIN lost ON lost.user_id=a.user_id AND lost.client_id=a.client_id
            JOIN clients c ON c.id=a.client_id
            WHERE a.created>? GROUP BY a.client_id,a.user_id,c.backchannel_uri`)
            .bind(...lostArgs, now, now - appSessionLifetimeMs),
        env.DB.prepare(`WITH lost(user_id,client_id) AS (${lostSql})
            DELETE FROM app_sessions
            WHERE EXISTS(SELECT 1 FROM lost WHERE lost.user_id=app_sessions.user_id AND lost.client_id=app_sessions.client_id)`)
            .bind(...lostArgs),
        env.DB.prepare(`WITH lost(user_id,client_id) AS (${lostSql})
            DELETE FROM client_admissions
            WHERE source='workspace'
              AND EXISTS(SELECT 1 FROM lost WHERE lost.user_id=client_admissions.user_id AND lost.client_id=client_admissions.client_id)`)
            .bind(...lostArgs)
    ];
}

// Ending access that came from a workspace (docs/WORKSPACES.md#signing-in-to-a-shared-app). Statements for the same
// batch that removes the member or closes the workspace. Run them BEFORE the statement that deletes the membership:
// they read workspace_members to tell which products the person still reaches through another workspace.
// accessEndStatements(env, workspaceId, userId) -> D1 statements
export function accessEndStatements(env, workspaceId, userId) {
    const realm = realmId(env), now = Date.now();
    const membership = `SELECT w.id,w.realm_id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
        WHERE w.id=? AND w.realm_id=? AND w.status='active' AND m.user_id=?`;
    const lostClients = {
        sql: `SELECT c.id FROM (${membership}) ending
              JOIN workspace_products ending_product ON ending_product.workspace_id=ending.id
              JOIN clients c ON c.realm_id=ending.realm_id AND c.product=ending_product.product AND c.workspaces='shared'
              WHERE NOT ${reachesProductSql('ending.realm_id', 'ending_product.product', '?', 'w.id<>ending.id')}`,
        args: [workspaceId, realm, userId, userId]
    };
    const sameWorkspace = `EXISTS(SELECT 1 FROM ending WHERE ending.id=agent_grants.workspace_id
        AND EXISTS(SELECT 1 FROM clients c WHERE c.id=agent_grants.app_id AND c.realm_id=ending.realm_id))`;
    const registered = `workspace_id IS NULL AND resource IN (
        SELECT wr.resource FROM workspace_resources wr JOIN ending ON ending.id=wr.workspace_id)`;
    return [
        ...logoutStatements(env, userId, null, null, lostClients),
        env.DB.prepare(`DELETE FROM client_admissions WHERE user_id=? AND source='workspace' AND client_id IN (${lostClients.sql})`)
            .bind(userId, ...lostClients.args),
        ...endWorkspaceGrants(env, now, `WITH ending AS (${membership})`, [workspaceId, realm, userId],
            `user_id=? AND (${sameWorkspace} OR ${registered})`, [userId]),
        env.DB.prepare(`UPDATE service_clients SET status='disabled',updated=?
            WHERE workspace_id=? AND realm_id=? AND accountable_user_id=? AND source='workspace' AND status='active'`)
            .bind(now, workspaceId, realm, userId)
    ];
}

// Constant-statement set-based teardown for closing a workspace. Run BEFORE setting status='closed'.
export function workspaceCloseAccessEndStatements(env, workspaceId, now = Date.now()) {
    const realm = realmId(env);
    const ending = `SELECT w.id,w.realm_id FROM workspaces w WHERE w.id=? AND w.realm_id=? AND w.status='active'`;
    const lost = `SELECT DISTINCT ending_member.user_id,c.id AS client_id
        FROM (${ending}) ending
        JOIN workspace_members ending_member ON ending_member.workspace_id=ending.id
        JOIN workspace_products ending_product ON ending_product.workspace_id=ending.id
        JOIN clients c ON c.realm_id=ending.realm_id AND c.product=ending_product.product AND c.workspaces='shared'
        WHERE NOT ${reachesProductSql('ending.realm_id', 'ending_product.product', 'ending_member.user_id', 'w.id<>ending.id')}`;
    const sameWorkspace = `EXISTS(SELECT 1 FROM ending WHERE ending.id=agent_grants.workspace_id
        AND EXISTS(SELECT 1 FROM clients c WHERE c.id=agent_grants.app_id AND c.realm_id=ending.realm_id))`;
    const registered = `workspace_id IS NULL AND resource IN (
        SELECT wr.resource FROM workspace_resources wr JOIN ending ON ending.id=wr.workspace_id)`;
    return [
        ...bulkAccessTeardown(env, lost, [workspaceId, realm], now),
        ...endWorkspaceGrants(env, now, `WITH ending AS (${ending})`, [workspaceId, realm],
            `${sameWorkspace} OR ${registered}`, []),
        env.DB.prepare(`UPDATE service_clients SET status='disabled',updated=?
            WHERE workspace_id=? AND realm_id=? AND source='workspace' AND status='active'`)
            .bind(now, workspaceId, realm)
    ];
}

export function productAccessEndStatements(env, workspaceId, products, now) {
    if (!products.length) return [];
    const realm = realmId(env), removed = JSON.stringify(products);
    const lost = `SELECT DISTINCT ending_member.user_id,c.id AS client_id
        FROM workspaces ending
        JOIN workspace_members ending_member ON ending_member.workspace_id=ending.id
        JOIN workspace_products ending_product ON ending_product.workspace_id=ending.id
        JOIN clients c ON c.realm_id=ending.realm_id AND c.product=ending_product.product AND c.workspaces='shared'
        WHERE ending.id=? AND ending.realm_id=? AND ending.status='active'
          AND ending_product.product IN (SELECT value FROM json_each(?))
          AND NOT ${reachesProductSql('ending.realm_id', 'ending_product.product', 'ending_member.user_id', 'w.id<>ending.id')}`;
    const affectedClients = `SELECT c.id FROM clients c JOIN workspace_products p ON p.product=c.product
        WHERE c.realm_id=? AND c.workspaces='shared' AND p.workspace_id=?
          AND p.product IN (SELECT value FROM json_each(?))`;
    return [
        ...bulkAccessTeardown(env, lost, [workspaceId, realm, removed], now),
        ...endWorkspaceGrants(env, now, '', [], `(workspace_id=? OR (workspace_id IS NULL AND EXISTS(
            SELECT 1 FROM workspace_resources wr WHERE wr.workspace_id=? AND wr.resource=agent_grants.resource AND wr.client_id=agent_grants.app_id)))
            AND app_id IN (${affectedClients})`, [workspaceId, workspaceId, realm, workspaceId, removed]),
        env.DB.prepare(`UPDATE service_clients SET status='disabled',updated=?
            WHERE workspace_id=? AND realm_id=? AND source='workspace' AND status='active'
              AND app_id IN (${affectedClients})`)
            .bind(now, workspaceId, realm, realm, workspaceId, removed)
    ];
}

function endWorkspaceGrants(env, now, cte, cteArgs, match, args) {
    const live = `revoked_at IS NULL AND expires_at>? AND (${match})`;
    return [
        env.DB.prepare(`${cte} INSERT INTO agent_revocation_outbox(id,grant_id,app_id,user_id,resource,uri,created,reason)
            SELECT lower(hex(randomblob(16))),id,app_id,user_id,resource,coalesce(
                (SELECT c.backchannel_uri FROM clients c WHERE c.id=agent_grants.app_id),''
            ),?,'workspace_access_ended' FROM agent_grants WHERE ${live}`).bind(...cteArgs, now, now, ...args),
        env.DB.prepare(`${cte} UPDATE agent_grants SET revoked_at=? WHERE ${live}`).bind(...cteArgs, now, now, ...args)
    ];
}
