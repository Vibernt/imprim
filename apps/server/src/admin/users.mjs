import { invariant } from '../lib/errors.mjs';
import { recipientLocale } from '../i18n/index.mjs';
import { disableAccountableMachines, endAccess } from '../services/access.mjs';
import { appAddressAllowedSql } from '../services/admission.mjs';
import { auditStatement, isAssertionError } from './auth.mjs';
import { realmId } from '../realms/realm.mjs';
import { logoutStatements } from '../oidc/backchannel.mjs';
import { notify } from '../services/notify.mjs';
import { userEventStatements } from '../services/user-events.mjs';
import { workspaceEventStatements } from '../workspaces/events.mjs';
// An admin acts only on people of equal or lower role: a realm admin cannot block, delete, merge, revoke a session
// of, or reset the second factor of a platform admin.
const RANK = { realm: 1, platform: 2 };
const rankSql = (realmExpr, emailExpr) => `coalesce((SELECT CASE role WHEN 'platform' THEN 2 WHEN 'realm' THEN 1 ELSE 0 END FROM admins WHERE realm_id=${realmExpr} AND email=${emailExpr}), 0)`;
export async function requireRank(env, actor, targetEmail) {
    const realm = realmId(env);
    const actorEmail = (await env.DB.prepare('SELECT email FROM users WHERE id=? AND realm_id=?').bind(actor, realm).first())?.email?.toLowerCase();
    const roles = await env.DB.prepare('SELECT email,role FROM admins WHERE realm_id=? AND (email=? OR email=?)').bind(realm, actorEmail ?? '', targetEmail.toLowerCase()).all();
    const rank = email => RANK[roles.results.find(r => r.email.toLowerCase() === email?.toLowerCase())?.role] ?? 0;
    invariant(rank(actorEmail) >= rank(targetEmail), 'access_denied', 'You cannot change an administrator with a higher role.', 403);
}
export function rankAssertion(env, actor, targetEmail) {
    const realm = realmId(env);
    return env.DB.prepare(`INSERT INTO admin_assertions(ok) SELECT CASE WHEN
        ${rankSql('?', '(SELECT email FROM users WHERE id=? AND realm_id=?)')} >= ${rankSql('?', '?')}
        THEN 1 ELSE 0 END`).bind(realm, actor, realm, realm, targetEmail);
}
async function deleteWorkspaceStatements(env, actor, userId, now) {
    const realm = realmId(env);
    const { results: memberships } = await env.DB.prepare(`SELECT w.id,w.kind,m.role,
        EXISTS(SELECT 1 FROM workspace_members o WHERE o.workspace_id=w.id AND o.user_id<>? AND o.role='owner') AS has_other_owner
        FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
        WHERE m.user_id=? AND w.realm_id=? AND w.status='active' ORDER BY w.id`).bind(userId, userId, realm).all();
    const { results: personalRows } = await env.DB.prepare(`SELECT id FROM workspaces
        WHERE personal_owner=? AND realm_id=? AND status='active' ORDER BY id`).bind(userId, realm).all();
    invariant(!memberships.some(row => row.kind === 'team' && row.role === 'owner' && !row.has_other_owner),
        'last_owner', 'Transfer ownership or close team workspaces where this user is the only owner first.', 409);
    const teamIds = memberships.filter(row => row.kind === 'team').map(row => row.id);
    const personalIds = [...new Set([...memberships.filter(row => row.kind === 'personal').map(row => row.id), ...personalRows.map(row => row.id)])];
    if (personalIds.length) {
        const { results: holds } = await env.DB.prepare(`SELECT reason FROM workspace_holds
            WHERE workspace_id IN (SELECT value FROM json_each(?)) ORDER BY workspace_id,client_id`)
            .bind(JSON.stringify(personalIds)).all();
        invariant(!holds.length, 'workspace_held', 'Personal workspace is held. Reasons include ' + holds.map(hold => hold.reason).join(', '), 409);
    }
    const allIds = [...new Set([...teamIds, ...personalIds])];
    const statements = [
        env.DB.prepare(`INSERT INTO admin_assertions(ok) SELECT CASE WHEN
            NOT EXISTS(SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
                WHERE m.user_id=? AND w.realm_id=? AND w.status='active' AND w.kind='team' AND m.role='owner'
                  AND NOT EXISTS(SELECT 1 FROM workspace_members o WHERE o.workspace_id=w.id AND o.user_id<>m.user_id AND o.role='owner'))
            AND NOT EXISTS(SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
                WHERE m.user_id=? AND w.realm_id=? AND w.status='active' AND w.id NOT IN (SELECT value FROM json_each(?)))
            AND NOT EXISTS(SELECT 1 FROM workspaces w
                WHERE w.personal_owner=? AND w.realm_id=? AND w.status='active' AND w.id NOT IN (SELECT value FROM json_each(?)))
            AND NOT EXISTS(SELECT 1 FROM workspace_holds h
                WHERE h.workspace_id IN (SELECT value FROM json_each(?)))
            THEN 1 ELSE 0 END`).bind(userId, realm, userId, realm, JSON.stringify(allIds), userId, realm, JSON.stringify(personalIds), JSON.stringify(personalIds))
    ];
    for (const workspaceId of teamIds) {
        statements.push(
            env.DB.prepare("UPDATE workspaces SET version=version+1 WHERE id=? AND status='active'").bind(workspaceId),
            env.DB.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?').bind(workspaceId, userId),
            ...workspaceEventStatements(env, workspaceId, 'workspace-member-removed', { userId }),
            env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
                SELECT 'workspace-member-removed',?,?,json_object('sub',?,'source','admin_console','version',version),?,realm_id
                FROM workspaces WHERE id=?`).bind(actor, workspaceId, userId, now, workspaceId)
        );
    }
    for (const workspaceId of personalIds) {
        statements.push(
            env.DB.prepare("UPDATE workspaces SET status='closed',closed_at=?,version=version+1 WHERE id=? AND status='active'").bind(now, workspaceId),
            ...workspaceEventStatements(env, workspaceId, 'workspace-closed'),
            env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
                SELECT 'workspace-closed',?,?,json_object('source','admin_console','version',version),?,realm_id
                FROM workspaces WHERE id=?`).bind(actor, workspaceId, now, workspaceId)
        );
    }
    return statements;
}
function purgeUserCredentials(env, id, includeIdentities) {
    return [
        ...(includeIdentities ? [env.DB.prepare('DELETE FROM user_identities WHERE user_id=?').bind(id)] : []),
        env.DB.prepare('DELETE FROM user_passwords WHERE user_id=?').bind(id),
        env.DB.prepare('DELETE FROM mfa_factors WHERE user_id=?').bind(id),
        env.DB.prepare('DELETE FROM recovery_codes WHERE user_id=?').bind(id),
        env.DB.prepare('DELETE FROM webauthn_credentials WHERE user_id=?').bind(id),
        env.DB.prepare('DELETE FROM trusted_devices WHERE user_id=?').bind(id),
        env.DB.prepare('DELETE FROM client_admissions WHERE user_id=?').bind(id),
        env.DB.prepare('DELETE FROM email_changes WHERE user_id=?').bind(id),
        env.DB.prepare('DELETE FROM seen_devices WHERE user_id=?').bind(id)
    ];
}
export async function changeUser(env, actor, id, action, survivor, confirmSourceEmail) {
    const realm = realmId(env);
    const user = await env.DB.prepare('SELECT * FROM users WHERE id=? AND realm_id=?').bind(id, realm).first();
    invariant(user, 'not_found', 'User not found.', 404);
    invariant(!user.merged_into, 'invalid_request', 'User unavailable.');
    invariant(id !== actor, 'invalid_request', 'Administrators cannot change their own status or merge themselves.');
    await requireRank(env, actor, user.email);
    invariant(['block','unblock','delete','merge'].includes(action), 'invalid_request', 'Unknown user action.');
    if (action === 'unblock') {
        invariant(user.status === 'blocked', 'invalid_request', 'Only a blocked user can be unblocked.');
        let result;
        try {
            result = await env.DB.batch([
                rankAssertion(env, actor, user.email),
                env.DB.prepare("UPDATE users SET status='active' WHERE id=? AND status='blocked' AND email=? AND merged_into IS NULL RETURNING id").bind(id, user.email),
                env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id) SELECT 'admin_unblock',?,?,?,?,? WHERE changes()=1`)
                    .bind(actor, id, '{}', Date.now(), env.REALM?.id ?? null),
                // Only if this unblock won: a racing delete leaves the person deleted and no event goes out.
                ...userEventStatements(env, id, 'user-unblocked', {}, { sql: "EXISTS(SELECT 1 FROM users WHERE id=? AND status='active')", args: [id] })
            ]);
        } catch (error) {
            if (String(error.message).includes('admin_assertions')) invariant(false, 'conflict', 'User changed; reload.', 409);
            throw error;
        }
        invariant(result[1].results.length === 1, 'conflict', 'User changed; reload.', 409);
        return { id, status: 'active' };
    }
    invariant(user.status !== 'deleted', 'invalid_request', 'Deleted users cannot be changed.');
    const now = Date.now();
    const statements = [rankAssertion(env, actor, user.email)];
    if (action === 'merge') {
        invariant(typeof confirmSourceEmail === 'string' && confirmSourceEmail === user.email, 'invalid_request', 'Retype the source email to confirm deletion into the survivor.');
        invariant(typeof survivor === 'string' && survivor !== id && survivor !== actor, 'invalid_request', 'Choose a different surviving user.');
        const target = await env.DB.prepare("SELECT id,email FROM users WHERE id=? AND realm_id=? AND status='active' AND merged_into IS NULL").bind(survivor, realm).first();
        invariant(target, 'invalid_request', 'Surviving user must be active.');
        await requireRank(env, actor, target.email);
        const hasWorkspace = await env.DB.prepare(`SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
            WHERE m.user_id=? AND w.realm_id=? AND w.status='active'`).bind(id, realm).first();
        invariant(!hasWorkspace, 'workspace_member', 'Remove this user from active workspaces and close any personal workspace before merging.', 409);
        const conflict = await env.DB.prepare(`SELECT 1 FROM user_identities a JOIN user_identities b ON a.provider=b.provider
            WHERE a.user_id=? AND b.user_id=?`).bind(id, survivor).first();
        invariant(!conflict, 'merge_conflict', 'Both users have an identity from the same provider.', 409);
        // Atomic assertions protect against concurrent rank changes, provider linking, workspace joins, or status changes.
        statements.push(
            rankAssertion(env, actor, target.email),
            env.DB.prepare(`INSERT INTO admin_assertions(ok) SELECT CASE WHEN
                EXISTS(SELECT 1 FROM users WHERE id=? AND realm_id=? AND email=? AND status='active' AND merged_into IS NULL)
                AND NOT EXISTS(SELECT 1 FROM user_identities a JOIN user_identities b ON a.provider=b.provider WHERE a.user_id=? AND b.user_id=?)
                AND NOT EXISTS(SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id WHERE m.user_id=? AND w.realm_id=? AND w.status='active')
                THEN 1 ELSE 0 END`).bind(survivor, realm, target.email, id, survivor, id, realm)
        );
    }
    if (action === 'delete') statements.push(...await deleteWorkspaceStatements(env, actor, id, now));
    statements.push(env.DB.prepare(`INSERT INTO admin_assertions(ok) SELECT CASE WHEN
        EXISTS(SELECT 1 FROM users WHERE id=? AND status=? AND email=? AND merged_into IS NULL) THEN 1 ELSE 0 END`).bind(id, user.status, user.email));
    statements.push(...userEventStatements(env, id, action === 'block' ? 'user-blocked' : action === 'merge' ? 'user-merged' : 'user-deleted', action === 'merge' ? { into: survivor } : {}));
    statements.push(...endAccess(env, id));
    if (action === 'delete' || action === 'merge') statements.push(disableAccountableMachines(env, id, now));
    if (action === 'merge') {
        // Survivor also reauthenticates: no session/grant silently gains a newly linked identity.
        statements.push(...endAccess(env, survivor));
        statements.push(
            env.DB.prepare('UPDATE user_identities SET user_id=? WHERE user_id=?').bind(survivor, id),
            // Copy only direct app admissions, never workspace-derived admissions, and never onto a platform admin.
            env.DB.prepare(`INSERT OR IGNORE INTO client_admissions(user_id,client_id,created,source)
                SELECT ?,a.client_id,a.created,'app' FROM client_admissions a
                JOIN users u ON u.id=? AND u.realm_id=?
                WHERE a.user_id=? AND a.source='app' AND ${appAddressAllowedSql('u.realm_id', 'u.email')}`)
                .bind(survivor, survivor, realm, id),
            ...purgeUserCredentials(env, id, false)
        );
    }
    if (action === 'delete') statements.push(...purgeUserCredentials(env, id, true));
    const status = action === 'block' ? 'blocked' : 'deleted';
    statements.push(env.DB.prepare('UPDATE users SET status=?,merged_into=? WHERE id=?').bind(status, action === 'merge' ? survivor : null, id),
        auditStatement(env, actor, `admin_${action}`, id, action === 'merge' ? { surviving_id: survivor } : {}));
    try { await env.DB.batch(statements); }
    catch (error) {
        if (isAssertionError(error)) {
            if (action === 'delete') {
                const { results: holds } = await env.DB.prepare(`SELECT h.reason FROM workspace_holds h JOIN workspaces w ON w.id=h.workspace_id
                    WHERE w.personal_owner=? AND w.realm_id=? AND w.status='active' ORDER BY h.workspace_id,h.client_id`).bind(id, realm).all();
                invariant(!holds.length, 'workspace_held', 'Personal workspace is held. Reasons include ' + holds.map(hold => hold.reason).join(', '), 409);
            }
            invariant(false, 'conflict', 'User changed; reload.', 409);
        }
        throw error;
    }
    return { id, status, ...(action === 'merge' ? { merged_into: survivor } : {}) };
}
export { users, userDetail } from './user-read.mjs';
// Admin MFA reset (a person lost their authenticator): factors, recovery codes and remembered browsers go, identity
// sessions end (apps by back-channel), and the person enrols again at their next sign-in. A reason is required and
// recorded; the person is told by email. Runs inside mutationEnvironment, so it needs a fresh admin second factor.
export async function resetMfa(env, actor, id, reason) {
    invariant(typeof reason === 'string' && reason.trim().length >= 5 && reason.length <= 500, 'invalid_request', 'Give a reason (5 to 500 characters); it goes in the audit log.');
    const user = await env.DB.prepare("SELECT * FROM users WHERE id=? AND realm_id=? AND status='active' AND merged_into IS NULL").bind(id, realmId(env)).first();
    invariant(user, 'not_found', 'User not found.', 404);
    invariant(id !== actor, 'invalid_request', 'Administrators cannot reset their own second factor.');
    await requireRank(env, actor, user.email);
    try {
        await env.DB.batch([
            rankAssertion(env, actor, user.email),
            env.DB.prepare("INSERT INTO admin_assertions(ok) SELECT CASE WHEN EXISTS(SELECT 1 FROM users WHERE id=? AND email=? AND status='active' AND merged_into IS NULL) THEN 1 ELSE 0 END").bind(id, user.email),
            env.DB.prepare('DELETE FROM mfa_factors WHERE user_id=?').bind(id), env.DB.prepare('DELETE FROM recovery_codes WHERE user_id=?').bind(id),
            env.DB.prepare('DELETE FROM webauthn_credentials WHERE user_id=?').bind(id),
            env.DB.prepare('DELETE FROM trusted_devices WHERE user_id=?').bind(id),
            ...logoutStatements(env, id), env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(id),
            ...userEventStatements(env, id, 'mfa-reset'),
            auditStatement(env, actor, 'admin_mfa_reset', id, { reason: reason.trim() })]);
    } catch (error) {
        if (String(error.message).includes('admin_assertions')) invariant(false, 'conflict', 'User changed; reload.', 409);
        throw error;
    }
    // The person's language, not the administrator's: their saved choice, else the realm's.
    notify(env, env.CTX, user.email, 'mfa_reset', { reason: reason.trim() }, { locale: recipientLocale(env, user.locale) });
    return { id, mfa_reset: true };
}
