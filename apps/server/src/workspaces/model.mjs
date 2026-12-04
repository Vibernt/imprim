import { msg, t } from '../i18n/index.mjs';
import { invariant } from '../lib/errors.mjs';
import { realmId } from '../realms/realm.mjs';
import { normalizeEmail } from '../services/admission.mjs';
import { dispatchDeliveries } from '../services/outbox.mjs';
import { resourceUrl, underPrefix } from '../agents/uris.mjs';
import { agentSettings } from '../agents/settings.mjs';
import { adminWriteGuard } from '../admin/auth.mjs';
import { liveActorSession } from './actor.mjs';
import { invitationAddressCheck, noSignInAddress } from './email.mjs';
import { workspaceEventStatements } from './events.mjs';
import { accessEndStatements, productAccessEndStatements, workspaceCloseAccessEndStatements } from './teardown.mjs';
import { joinableTeamWorkspaces, memberRoleExists as membership, openInvitationRows, productList, realmWorkspacesOn,
    usingProduct, withProducts, workspaceMemberPage } from './queries.mjs';

const PRODUCT = /^[a-z][a-z0-9-]{1,39}$/;
const ownProductRequired = 'An app may only use its own product.';
export const workspaceRoles = ['owner', 'admin', 'member', 'viewer'];
const invitationLifetime = 30 * 86400000;
export const workspaceId = () => 'ws_' + crypto.randomUUID().replaceAll('-', '');

export async function workspacesEnabled(env) {
    // The request's realm binding exposes the id, but does not project arbitrary config into env.
    return Boolean(await env.DB.prepare(realmWorkspacesOn).bind(realmId(env)).first());
}

const workspaceRead = (env, client, id) => env.DB.prepare(`SELECT w.id AS workspace_id,w.name,w.kind,w.created_via,w.status,w.version,${productList} AS products
    FROM workspaces w WHERE w.id=? AND w.realm_id=? AND ${usingProduct}`).bind(id, realmId(env), client.product);
const foundWorkspace = row => {
    invariant(row, 'not_found', 'Workspace not found.', 404);
    return withProducts(row);
};

export async function memberships(env, client, sub) {
    const { results } = await env.DB.prepare(`SELECT w.id AS workspace_id,w.name,w.kind,w.created_via,m.role,w.version,${productList} AS products
        FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
        WHERE w.realm_id=? AND w.status='active' AND m.user_id=? AND ${usingProduct} ORDER BY w.created,w.id`)
        .bind(realmId(env), sub, client.product).all();
    return results.map(withProducts);
}

export async function getWorkspace(env, client, id) {
    return foundWorkspace(await workspaceRead(env, client, id).first());
}

export async function workspaceMembers(env, client, id, limit, after) {
    const [workspace, page] = await env.DB.batch([
        workspaceRead(env, client, id),
        workspaceMemberPage(env, id, limit, after)
    ]);
    return { version: foundWorkspace(workspace.results[0]).version, rows: page.results };
}

export async function workspaceInvitations(env, client, id) {
    const [workspace, invitations] = await env.DB.batch([
        workspaceRead(env, client, id),
        openInvitationRows(env, id)
    ]);
    foundWorkspace(workspace.results[0]);
    return invitations.results;
}

function boundedText(value, max, field) {
    invariant(typeof value === 'string' && value.trim() && !value.includes('\0') && [...value.trim()].length <= max,
        'invalid_request', msg('{field} must be between 1 and {max} characters.'), 400, { field, max });
    return value.trim();
}

function validProducts(products, client) {
    invariant(Array.isArray(products), 'invalid_request', 'Invalid products.');
    invariant(products.every(p => client ? p === client.product : typeof p === 'string' && PRODUCT.test(p)),
        'invalid_request', client ? ownProductRequired : 'Invalid products.');
    return [...new Set(products)];
}

function validRole(role) {
    invariant(workspaceRoles.includes(role), 'invalid_request', msg('Invalid workspace role.'));
    return role;
}

const check = (sql, args, code, message, status) => ({ sql, args, code, message, status });
const denied = (sql, args, message = msg('Workspace permissions are required.')) => check(sql, args, 'access_denied', message, 403);
const missing = (sql, args, message = msg('Workspace not found.')) => check(sql, args, 'not_found', message, 404);
const conflict = (sql, args, code, message) => check(sql, args, code, message, 409);

function writeChecks(env, client, actor, id, now, creating, joinGuard) {
    const realm = realmId(env);
    const account = !client && actor?.source === 'account';
    invariant(!account || !actor.admin, 'access_denied', msg('Workspace permissions are required.'), 403);
    const checks = [missing(`EXISTS(${realmWorkspacesOn})`, [realm])];
    if (client) {
        checks.push(missing(`EXISTS(SELECT 1 FROM clients WHERE id=? AND realm_id=? AND secret_hash IS ?
            AND workspaces='shared' AND product=?)`, [client.id, realm, client.secret_hash, client.product]));
    } else if (!account) {
        const { sql, args } = adminWriteGuard(env, actor.admin, true, Date.now());
        checks.push(conflict(sql, args, 'conflict', 'Authorization or account changed; reload and reauthenticate.'));
    }
    if (!creating) {
        const productVisibility = joinGuard ? `(${usingProduct} OR (w.status='active' AND ${joinGuard.sql}))` : usingProduct;
        const productGuard = client ? ` AND ${productVisibility}` : '';
        if (account) checks.push(missing(`EXISTS(SELECT 1 FROM workspaces w WHERE w.id=? AND w.realm_id=?
            AND w.status='active') AND ${membership()}`, [id, realm, id, actor.user.id]));
        else checks.push(
                missing(`EXISTS(SELECT 1 FROM workspaces w WHERE w.id=? AND w.realm_id=?${productGuard})`,
                    [id, realm, ...(client ? [client.product] : []), ...(joinGuard?.args ?? [])]),
                conflict("EXISTS(SELECT 1 FROM workspaces WHERE id=? AND status='active')", [id], 'workspace_closed', 'Workspace is closed.'));
    }
    if (actor && (client || account)) checks.push(check(`EXISTS(SELECT 1 ${liveActorSession})`, [actor.session.sid, actor.user.id, now, realm],
        account ? 'login_required' : 'invalid_request', account ? 'Sign in first.' : 'Actor token does not name a live session.', account ? 401 : 400));
    return checks;
}

// The conditional write claims the next version. The assertion aborts the batch if no version was claimed,
// unless all guards passed and the requested state already exists.
export async function guardedWrite(env, { client, actor, auditActor, id, now = Date.now(), checks, create, joinGuard,
    effects = [], afterEvent = [], event, eventOptions, audit, detail = {}, auditFlags = {}, writeIf, finalEffect }) {
    const guards = [...writeChecks(env, client, actor, id, now, Boolean(create), joinGuard), ...checks];
    const where = guards.map(guard => `(${guard.sql})`).join(' AND '), args = guards.flatMap(guard => guard.args);
    const condition = writeIf ? ` AND (${writeIf.sql})` : '', conditionArgs = writeIf?.args ?? [];
    const write = create
        ? env.DB.prepare(`INSERT INTO workspaces(id,realm_id,kind,name,personal_owner,created,created_via) SELECT ?,?,?,?,?,?,? WHERE ${where}`)
            .bind(id, realmId(env), create.kind, create.name, create.owner, now, create.via ?? null, ...args)
        : env.DB.prepare(`UPDATE workspaces SET version=version+1 WHERE id=? AND ${where}${condition}`).bind(id, ...args, ...conditionArgs);
    const assertion = writeIf
        ? env.DB.prepare(`INSERT INTO admin_assertions(ok) SELECT 0 WHERE changes()<>1 AND NOT (${where} AND NOT (${writeIf.sql}))`)
            .bind(...args, ...conditionArgs)
        : env.DB.prepare('INSERT INTO admin_assertions(ok) SELECT CASE WHEN changes()=1 THEN 1 ELSE 0 END');
    const flags = Object.entries(auditFlags).filter(([, guard]) => guard);
    const auditDetail = flags.reduce((json, [key, guard]) =>
        `json_patch(${json}, CASE WHEN (${guard.sql}) THEN '{"${key}":true}' ELSE '{}' END)`, '?');
    const source = client ? { client_id: client.id } : { source: actor.source === 'account' ? 'account' : 'admin_console' };
    const record = env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
        SELECT ?,?,?,json_set(${auditDetail},'$.version',version),?,realm_id FROM workspaces WHERE id=?${condition}`)
        .bind(audit ?? event, auditActor ?? actor?.user.id ?? client.id, id, JSON.stringify({ ...detail, ...source }),
            ...flags.flatMap(([, guard]) => guard.args), now, id, ...conditionArgs);
    let result;
    try {
        result = await env.DB.batch([write, assertion, ...effects, ...workspaceEventStatements(env, id, event, { ...eventOptions, writeIf }),
            ...afterEvent, record, ...(finalEffect ? [finalEffect] : []),
            env.DB.prepare(`SELECT w.id AS workspace_id,w.name,w.kind,w.created_via,w.status,w.version,${productList} AS products FROM workspaces w WHERE w.id=?`).bind(id)]);
    } catch (error) {
        if (![error.message, error.cause?.message].some(message => message?.includes('CHECK constraint failed: admin_assertions'))) throw error;
        const failed = await env.DB.prepare(`SELECT CASE ${guards.map((guard, i) => `WHEN NOT (${guard.sql}) THEN ${i}`).join(' ')} END AS failure`)
            .bind(...args).first();
        const guard = failed?.failure == null ? null : guards[failed.failure];
        if (guard) {
            const message = typeof guard.message === 'function' ? await guard.message() : guard.message;
            invariant(false, guard.code, message, guard.status, undefined, guard.reason);
        }
        invariant(false, 'conflict', msg('Workspace or permissions changed. Reload and try again.'), 409);
    }
    invariant(writeIf || result[0].meta.changes === 1, 'conflict', msg('Workspace write was not applied.'), 409);
    if (result[0].meta.changes === 1 && typeof env.LOGOUT_QUEUE?.send === 'function' && !(audit === 'workspace_signup' && detail.signup_request_id))
        env.CTX?.waitUntil(dispatchDeliveries(env).catch(() => {}));
    return withProducts(result.at(-1).results[0]);
}

const adminMember = membership("AND role IN ('owner','admin')");
const ownerMember = membership("AND role='owner'");
const hasActiveOwner = `EXISTS(SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id
    WHERE m.workspace_id=? AND m.role='owner' AND u.status='active' AND u.merged_into IS NULL)`;
const teamWorkspace = "EXISTS(SELECT 1 FROM workspaces WHERE id=? AND kind='team')";
const inactiveUser = "EXISTS(SELECT 1 FROM users u WHERE u.id=? AND (u.status<>'active' OR u.merged_into IS NOT NULL))";
const realmAdminIdentity = `EXISTS(SELECT 1 FROM users u JOIN admins a ON a.realm_id=u.realm_id AND a.email=u.email
    JOIN sessions s ON s.user_id=u.id
    WHERE u.id=? AND u.email_verified=1 AND u.status='active' AND u.merged_into IS NULL
      AND a.role='realm' AND s.sid=? AND s.expires_at>?)`;
const actorHasMfa = `EXISTS(SELECT 1 FROM sessions s WHERE s.user_id=? AND s.sid=? AND s.expires_at>? AND s.mfa_at IS NOT NULL)`;
const realmAdmin = `(${realmAdminIdentity} AND ${actorHasMfa})`;
const realmAdminArgs = (actor, now) => [actor.user.id, actor.session.sid, now];
const realmAdminFullArgs = (actor, now) => [...realmAdminArgs(actor, now), actor.user.id, actor.session.sid, now];
const mfaRequiredForAdmin = (sql, args) => check(sql, args, 'mfa_required', 'Confirm your second factor before performing this workspace operation.', 403);
const actorRole = (id, actor, sql = adminMember, unjoined) => unjoined
    ? denied(`(${sql} OR (${unjoined.sql}))`, [id, actor.user.id, ...unjoined.args])
    : denied(sql, [id, actor.user.id]);
const manage = (id, actor, unjoined) => actor.admin ? [] : [actorRole(id, actor, adminMember, unjoined)];
const flag = (client, name) => denied(`EXISTS(SELECT 1 FROM clients WHERE id=? AND ${name}='on')`, [client.id], 'App is not enabled for this workspace operation.');

export async function joinableWorkspaces(env, client, actor) {
    const { sql, args, code, message, status } = flag(client, 'workspace_admin');
    invariant(await env.DB.prepare(`SELECT 1 WHERE ${sql}`).bind(...args).first(), code, message, status);

    return joinableTeamWorkspaces(env, realmId(env), actor.user.id, client.product, 100);
}

// Product visibility and the live actor are checked by writeChecks. These writes leave the roster intact,
// so the audit can use the same predicate as the permission guard.
const unjoinedAppRule = (client, id) => client && {
    sql: `EXISTS(SELECT 1 FROM workspaces w WHERE w.id=? AND w.kind='team'
        AND NOT EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=w.id))
        AND EXISTS(SELECT 1 FROM clients WHERE id=? AND workspace_admin='on')`,
    args: [id, client.id]
};

export function addProducts(env, id, products, now) {
    return env.DB.prepare(`INSERT INTO workspace_products(workspace_id,product,created)
        SELECT ?,j.value,? FROM json_each(?) j WHERE true ON CONFLICT(workspace_id,product) DO NOTHING`).bind(id, now, JSON.stringify(products));
}

export function addWorkspaceOwner(env, id, owner, now) {
    return env.DB.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES(?,?,'owner',?,?)")
        .bind(id, owner, now, now);
}

function creationProducts(client, personal, products) {
    if (!client) return validProducts(products);
    if (!personal && products !== undefined) {
        invariant(Array.isArray(products) && products.length === 1 && products[0] === client.product,
            'invalid_request', ownProductRequired);
    }
    return [client.product];
}

function newInvitation(env, client, actor, id, email, role, now) {
    const invitationId = crypto.randomUUID(), expires = now + invitationLifetime;
    const statement = env.DB.prepare(`INSERT INTO workspace_invitations(id,workspace_id,email,role,invited_by,via_client,created,expires_at)
        VALUES(?,?,?,?,?,?,?,?)`).bind(invitationId, id, email, role, client || actor.source === 'account' ? actor.user.id : null, client?.id ?? null, now, expires);
    return { statement, expires, message: { invitationId, inviterId: actor.user.id, inviterEmail: actor.user.email } };
}

function invitationAddressGuard(env, client, id, products) {
    const { sql, args } = invitationAddressCheck(env, client, id, products);
    return conflict(sql, args, 'no_sign_in_address', noSignInAddress);
}

export async function createWorkspace(env, client, actor, body) {
    const kind = body.kind === undefined ? 'team' : body.kind, name = boundedText(body.name, 120, 'name');
    invariant(kind === 'team' || kind === 'personal', 'invalid_request', 'Invalid workspace kind.');
    const personal = kind === 'personal', now = Date.now(), id = workspaceId();
    const products = creationProducts(client, personal, body.products);
    const email = personal ? actor.user.email : normalizeEmail(body.first_owner_email);
    const owner = email === actor.user.email ? actor.user.id : null;
    const invitation = owner ? null : newInvitation(env, client, actor, id, email, 'owner', now);
    const checks = [...(client ? [flag(client, personal ? 'personal_workspaces' : 'workspace_admin')] : []),
        conflict('NOT EXISTS(SELECT 1 FROM workspaces WHERE id=?)', [id], 'conflict', 'Workspace id already exists.')];
    if (personal) checks.push(conflict('NOT EXISTS(SELECT 1 FROM workspaces WHERE personal_owner=?)', [actor.user.id],
        'personal_workspace_exists', 'This person already has a personal workspace.'));
    if (!personal) checks.push(conflict('EXISTS(SELECT 1 FROM users WHERE id=? AND email=?)',
        [actor.user.id, actor.user.email], 'conflict', 'Actor email changed. Reload and try again.'));
    if (invitation) checks.push(invitationAddressGuard(env, client, id, products));
    const ownerStatement = owner && addWorkspaceOwner(env, id, owner, now);
    const workspace = await guardedWrite(env, { client, actor, id, now, checks, create: { kind, name, owner: personal ? owner : null },
        effects: [addProducts(env, id, products, now), ownerStatement || invitation.statement],
        event: owner ? 'workspace-member-added' : 'workspace-updated',
        eventOptions: owner ? { userId: owner, payload: { role: 'owner' } } : { payload: { name } },
        audit: 'workspace-created', detail: { kind, ...(invitation ? { invitation_id: invitation.message.invitationId } : {}) } });
    return { workspace, invitation: invitation?.message };
}

export function renameWorkspace(env, client, actor, id, value) {
    const account = actor.source === 'account';
    const name = boundedText(value, 120, account ? t(env, 'Workspace name') : 'name');
    const checks = account ? [actorRole(id, actor, ownerMember)] : manage(id, actor);
    return guardedWrite(env, { client, actor, id, checks,
        effects: [env.DB.prepare('UPDATE workspaces SET name=? WHERE id=?').bind(name, id)],
        event: 'workspace-updated', detail: { name } });
}

export function setWorkspaceProducts(env, client, actor, id, body, signIn = null) {
    // An omitted list means no change on that side; a present value must still be an array of products.
    const add = validProducts(body.add ?? [], client), remove = validProducts(body.remove ?? [], client);
    invariant(!add.some(product => remove.includes(product)), 'invalid_request', 'A product cannot be added and removed together.');
    const now = Date.now();
    const checks = actor.admin ? [] : [
        flag(client, signIn ? 'join_workspaces' : 'workspace_admin'),
        ...(signIn
            ? [actorRole(id, actor, ownerMember)]
            : [
                denied(`(${ownerMember} OR ${realmAdminIdentity})`, [id, actor.user.id, ...realmAdminArgs(actor, now)]),
                mfaRequiredForAdmin(`(${ownerMember} OR ${actorHasMfa})`, [id, actor.user.id, actor.user.id, actor.session.sid, now])
            ])
    ];
    // Only adding the calling product can make an otherwise hidden workspace eligible for this write.
    // Visibility checks identity + app flag so a realm admin missing MFA receives 403 mfa_required rather than 404.
    const visibilityChecks = actor.admin ? [] : signIn ? checks : checks.slice(0, 2);
    const joinGuard = client && add.length ? {
        sql: visibilityChecks.map(guard => guard.sql).join(' AND '),
        args: visibilityChecks.flatMap(guard => guard.args)
    } : null;
    if (signIn) {
        checks.push(
            missing("EXISTS(SELECT 1 FROM workspaces WHERE id=? AND kind='team')", [id]),
            check(signIn.guard.sql, signIn.guard.args, 'invalid_request', 'This request was already answered or has expired.'));
        // Keep the product absent until events and audit are written so the same condition suppresses every
        // workspace change when another owner already added it. In either case consume the hosted decision.
        const writeIf = { sql: 'NOT EXISTS(SELECT 1 FROM workspace_products WHERE workspace_id=? AND product=?)', args: [id, client.product] };
        return guardedWrite(env, { client, actor, id, now, checks, joinGuard, writeIf,
            afterEvent: [signIn.claim], finalEffect: addProducts(env, id, add, now),
            event: 'workspace-products-changed', eventOptions: { extraProducts: add }, detail: { add, remove, via: 'sign_in' } });
    }
    // Capture recipients after adding and before deleting. The event payload projects the final product list.
    return guardedWrite(env, { client, actor, id, now, checks, joinGuard,
        effects: [addProducts(env, id, add, now)],
        afterEvent: [...productAccessEndStatements(env, id, remove, now),
            env.DB.prepare('DELETE FROM workspace_products WHERE workspace_id=? AND product IN (SELECT value FROM json_each(?))')
            .bind(id, JSON.stringify(remove))],
        event: 'workspace-products-changed', eventOptions: { removeProducts: remove }, detail: { add, remove } });
}

export async function inviteToWorkspace(env, client, actor, id, body) {
    const email = normalizeEmail(body.email), role = validRole(body.role), now = Date.now();
    const invitation = newInvitation(env, client, actor, id, email, role, now);
    const unjoined = role === 'owner' ? unjoinedAppRule(client, id) : null;
    const ownerFallback = actor.admin ? { sql: `NOT ${hasActiveOwner}`, args: [id] } : unjoined;
    const checks = [...(role === 'owner' ? [actorRole(id, actor, ownerMember, ownerFallback)] : manage(id, actor)),
        conflict("EXISTS(SELECT 1 FROM workspaces WHERE id=? AND kind='team')", [id],
            'personal_workspace', msg('A personal workspace does not take invitations.')),
        invitationAddressGuard(env, client, id)];
    await guardedWrite(env, { client, actor, id, now, checks, auditFlags: { unjoined },
        effects: [env.DB.prepare(`UPDATE workspace_invitations SET revoked_at=? WHERE workspace_id=? AND email=?
            AND accepted_at IS NULL AND revoked_at IS NULL`).bind(now, id, email), invitation.statement],
        event: 'workspace-updated', audit: 'workspace-invited', detail: { invitation_id: invitation.message.invitationId, role } });
    return { invitation: invitation.message, expires: invitation.expires };
}

export function revokeWorkspaceInvitation(env, client, actor, id, invitationId) {
    const open = 'id=? AND workspace_id=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>?', now = Date.now();
    const unjoined = unjoinedAppRule(client, id);
    return guardedWrite(env, { client, actor, id, now, auditFlags: { unjoined }, checks: [...manage(id, actor, unjoined),
        missing(`EXISTS(SELECT 1 FROM workspace_invitations WHERE ${open})`, [invitationId, id, now], msg('Invitation not found.'))],
        effects: [env.DB.prepare(`UPDATE workspace_invitations SET revoked_at=? WHERE ${open}`).bind(now, invitationId, id, now)],
        event: 'workspace-updated', audit: 'workspace-invitation-revoked', detail: { invitation_id: invitationId } });
}

function memberChangeChecks(id, actor, sub, role = null, allowSelfLeave = true) {
    const removing = role === null;
    const selfLeave = allowSelfLeave && removing && actor.user.id === sub;
    const ownerAuthority = actor.admin
        ? (role === 'owner'
            ? denied(`(${ownerMember} OR (${teamWorkspace} AND NOT ${hasActiveOwner}))`,
                [id, actor.user.id, id, id], msg('Only an owner may grant or remove the owner role.'))
            : denied(`(NOT ${ownerMember} OR ${ownerMember} OR (${teamWorkspace} AND ${inactiveUser}))`,
                [id, sub, id, actor.user.id, id, sub], msg('Only an owner may grant or remove the owner role.')))
        : denied(role === 'owner' ? ownerMember : `(NOT ${ownerMember} OR ${ownerMember})`,
            role === 'owner' ? [id, actor.user.id] : [id, sub, id, actor.user.id], msg('Only an owner may grant or remove the owner role.'));
    const lastOwner = role === 'owner' ? [] : [conflict(actor.admin
        ? `(NOT ${ownerMember} OR EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id!=? AND role='owner')
            OR (${teamWorkspace} AND ${inactiveUser} AND NOT ${hasActiveOwner}))`
        : `(NOT ${ownerMember} OR EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id!=? AND role='owner'))`,
        actor.admin ? [id, sub, id, sub, id, sub, id] : [id, sub, id, sub], 'last_owner', actor.source === 'account' && selfLeave
            ? 'Make someone else an owner first.' : msg('Workspace must keep an owner.'))];
    return [
        ...(actor.admin ? [] : [actorRole(id, actor, selfLeave ? membership() : adminMember)]),
        missing(membership(), [id, sub], msg('Workspace member not found.')),
        ...(actor.admin ? [...lastOwner, ownerAuthority] : [ownerAuthority, ...lastOwner])
    ];
}

export function setWorkspaceMemberRole(env, client, actor, id, sub, value) {
    const role = validRole(value), now = Date.now();
    const disableMachines = role === 'owner' || role === 'admin' ? [] : [env.DB.prepare(
        `UPDATE service_clients SET status='disabled',updated=?
         WHERE workspace_id=? AND realm_id=? AND accountable_user_id=? AND source='workspace' AND status='active'`)
        .bind(now, id, realmId(env), sub)];
    return guardedWrite(env, { client, actor, id, now, checks: memberChangeChecks(id, actor, sub, role),
        effects: [env.DB.prepare('UPDATE workspace_members SET role=?,updated=? WHERE workspace_id=? AND user_id=?').bind(role, now, id, sub),
            ...disableMachines],
        event: 'workspace-role-changed', eventOptions: { userId: sub, payload: { role } }, detail: { sub, role } });
}

export function removeWorkspaceMember(env, client, actor, id, sub, { allowSelfLeave = true } = {}) {
    const checks = memberChangeChecks(id, actor, sub, null, allowSelfLeave);
    if (actor.source === 'account') checks.push(conflict("EXISTS(SELECT 1 FROM workspaces WHERE id=? AND kind='team')",
        [id], 'personal_workspace', msg('Members cannot be removed from a personal workspace.')));
    return guardedWrite(env, { client, actor, id, checks,
        effects: [...accessEndStatements(env, id, sub),
            env.DB.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?').bind(id, sub)],
        event: 'workspace-member-removed', eventOptions: { userId: sub }, detail: { sub } });
}

export async function closeWorkspace(env, client, actor, id, confirm, { releaseOwnHold } = {}) {
    invariant(confirm === undefined || (typeof confirm === 'string' && !confirm.includes('\0') && [...confirm].length <= 120),
        'invalid_request', 'Confirmation must be text of at most 120 characters.');
    invariant(releaseOwnHold === undefined || typeof releaseOwnHold === 'boolean', 'invalid_request', 'release_own_hold must be true or false.');
    // The calling app's own hold stops blocking and is deleted in the same batch, so it goes only if the close commits.
    const ownHold = Boolean(client && releaseOwnHold);
    const now = Date.now();
    const otherHolds = ownHold ? ' AND client_id<>?' : '', holdArgs = ownHold ? [id, client.id] : [id];
    const held = conflict(`NOT EXISTS(SELECT 1 FROM workspace_holds WHERE workspace_id=?${otherHolds})`, holdArgs, 'workspace_held', async () => {
        const { results: holds } = await env.DB.prepare(`SELECT reason FROM workspace_holds WHERE workspace_id=?${otherHolds} ORDER BY client_id`).bind(...holdArgs).all();
        return 'Workspace is held. Reasons include ' + holds.map(hold => hold.reason).join(', ');
    });
    const unjoined = unjoinedAppRule(client, id);
    const standardClose = actorRole(id, actor, ownerMember, unjoined);
    const appFlag = client && flag(client, 'workspace_admin');
    // Keep the exact-name check separate so an eligible actor with a typo gets the same 400 as an owner.
    const adminCloseIdentity = appFlag && confirm !== undefined && {
        sql: `(${realmAdminIdentity} AND ${appFlag.sql})`, args: [...realmAdminArgs(actor, now), ...appFlag.args]
    };
    const adminClose = appFlag && confirm !== undefined && {
        sql: `(${realmAdmin} AND ${appFlag.sql})`, args: [...realmAdminFullArgs(actor, now), ...appFlag.args]
    };
    const permission = adminCloseIdentity
        ? [
            denied(`(${standardClose.sql} OR ${adminCloseIdentity.sql})`, [...standardClose.args, ...adminCloseIdentity.args]),
            mfaRequiredForAdmin(`(${standardClose.sql} OR ${actorHasMfa})`, [...standardClose.args, actor.user.id, actor.session.sid, now])
        ]
        : [standardClose];
    const checks = [...(actor.admin ? [] : permission), held,
        ...(confirm === undefined ? [] : [check('EXISTS(SELECT 1 FROM workspaces WHERE id=? AND name=?)',
            [id, confirm], 'invalid_request', 'The confirmation must match the workspace name.', 400)])];
    const realmAdminOnly = adminClose && {
        sql: `NOT (${standardClose.sql}) AND ${adminClose.sql}`, args: [...standardClose.args, ...adminClose.args]
    };
    return guardedWrite(env, { client, actor, id, now, checks, auditFlags: { unjoined, realm_admin: realmAdminOnly },
        effects: [...workspaceCloseAccessEndStatements(env, id, now),
            ...(ownHold ? [env.DB.prepare('DELETE FROM workspace_holds WHERE workspace_id=? AND client_id=?').bind(id, client.id)] : []),
            env.DB.prepare("UPDATE workspaces SET status='closed',closed_at=? WHERE id=?").bind(now, id)],
        event: 'workspace-closed', detail: ownHold ? { released_own_hold: true } : {} });
}

export function putWorkspaceHold(env, client, id, value) {
    const reason = boundedText(value, 200, 'reason'), now = Date.now();
    return guardedWrite(env, { client, id, now, checks: [],
        effects: [env.DB.prepare(`INSERT INTO workspace_holds(workspace_id,client_id,reason,created) VALUES(?,?,?,?)
            ON CONFLICT(workspace_id,client_id) DO UPDATE SET reason=excluded.reason`).bind(id, client.id, reason, now)],
        event: 'workspace-updated', audit: 'workspace-hold-put', detail: { reason } });
}

export function deleteWorkspaceHold(env, client, id) {
    return guardedWrite(env, { client, id, checks: [missing('EXISTS(SELECT 1 FROM workspace_holds WHERE workspace_id=? AND client_id=?)',
        [id, client.id], 'Workspace hold not found.')],
        effects: [env.DB.prepare('DELETE FROM workspace_holds WHERE workspace_id=? AND client_id=?').bind(id, client.id)],
        event: 'workspace-updated', audit: 'workspace-hold-deleted' });
}

function resourcePrefixCheck(client, resource) {
    resourceUrl(resource);
    invariant(agentSettings(client).agent_resource_prefixes.some(prefix => underPrefix(resource, prefix)),
        'invalid_target', 'That resource does not belong to this app.', 403);
    return denied('EXISTS(SELECT 1 FROM clients WHERE id=? AND agent_resource_prefixes=?)',
        [client.id, client.agent_resource_prefixes], 'App resource prefixes changed.');
}

export function putWorkspaceResource(env, client, id, resource, name) {
    const supplied = name != null;
    if (supplied) invariant(typeof name === 'string' && !/\p{Cc}/u.test(name) &&
        (name === '' || (name.trim() && [...name.trim()].length <= 80)),
    'invalid_request', 'Enter a resource name of 1 to 80 characters without control characters, or use an empty string to clear it.');
    const nextName = supplied ? name.trim() || null : null;
    const checks = [resourcePrefixCheck(client, resource),
        conflict('NOT EXISTS(SELECT 1 FROM workspace_resources WHERE resource=? AND (workspace_id<>? OR client_id<>?))',
            [resource, id, client.id], 'resource_registered', 'Resource is already registered.'),
        conflict(`NOT EXISTS(SELECT 1 FROM clients c,json_each(c.agent_workspace_resources) choice WHERE choice.value=?)`,
            [resource], 'resource_registered', 'Resource is already configured for workspace choice.')];
    const now = Date.now();
    const changedName = '(SELECT name FROM workspace_resources WHERE resource=?) IS NOT ?';
    const writeIf = { sql: `NOT EXISTS(SELECT 1 FROM workspace_resources WHERE resource=?) OR (?=1 AND ${changedName})`,
        args: [resource, Number(supplied), resource, nextName] };
    const nameAudit = env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
        SELECT 'workspace_resource_named',?,?,?,?,? WHERE ?=1 AND ${changedName}`)
        .bind(client.id, id, JSON.stringify({ workspace_id: id, resource }), now, realmId(env), Number(supplied), resource, nextName);
    // Write last so the version, outbox and both audit entries read the same old registration.
    const finalEffect = env.DB.prepare(`INSERT INTO workspace_resources(resource,workspace_id,client_id,created,name)
        SELECT ?,?,?,?,? WHERE ${writeIf.sql}
        ON CONFLICT(resource) DO UPDATE SET name=excluded.name`).bind(resource, id, client.id, now, nextName, ...writeIf.args);
    return guardedWrite(env, { client, id, now, checks, writeIf, afterEvent: [nameAudit], finalEffect, event: 'workspace-updated',
        audit: 'workspace-resource-put', detail: { resource } });
}

export function deleteWorkspaceResource(env, client, id, resource) {
    const checks = [resourcePrefixCheck(client, resource),
        missing('EXISTS(SELECT 1 FROM workspace_resources WHERE resource=? AND workspace_id=? AND client_id=?)',
            [resource, id, client.id], 'Workspace resource not found.')];
    const statement = env.DB.prepare('DELETE FROM workspace_resources WHERE resource=? AND workspace_id=? AND client_id=?')
        .bind(resource, id, client.id);
    return guardedWrite(env, { client, id, checks, effects: [statement], event: 'workspace-updated',
        audit: 'workspace-resource-deleted', detail: { resource } });
}

// The console supplies its verified session. App entry points still use a client and a live actor token.
export function adminWorkspaceWrites(env, admin) {
    const actor = { admin, user: { id: admin.user_id, email: admin.email } };
    return {
        create: body => createWorkspace(env, null, actor, { ...body, kind: 'team' }),
        rename: (id, name) => renameWorkspace(env, null, actor, id, name),
        products: (id, body) => setWorkspaceProducts(env, null, actor, id, body),
        invite: (id, body) => inviteToWorkspace(env, null, actor, id, body),
        revokeInvitation: (id, invitationId) => revokeWorkspaceInvitation(env, null, actor, id, invitationId),
        changeRole: (id, sub, role) => setWorkspaceMemberRole(env, null, actor, id, sub, role),
        removeMember: (id, sub) => removeWorkspaceMember(env, null, actor, id, sub),
        close: (id, confirm) => closeWorkspace(env, null, actor, id, confirm)
    };
}
