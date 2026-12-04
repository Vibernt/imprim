import { tokenShape } from '../lib/http.mjs';
import { invariant } from '../lib/errors.mjs';
import { randomToken, sha256 } from '../lib/crypto.mjs';
import { cookies, cookie, CSRF_COOKIE, SESSION_COOKIE, BROWSER_COOKIE } from '../auth/session.mjs';
import { confirmedFactors, FRESH_MFA_MS, forgetDevices } from '../auth/mfa.mjs';
import { normalizeEmail, isAdmin, appSignInBarred } from '../services/admission.mjs';
import { limitEmail, attempt } from '../auth/rate-limit.mjs';
import { disableAccountableMachines, endAccess } from '../services/access.mjs';
import { dispatchDeliveries } from '../services/outbox.mjs';
import { notify } from '../services/notify.mjs';
import { sendEmail } from '../services/email/send.mjs';
import { audit } from '../services/audit.mjs';
import { userEventStatements } from '../services/user-events.mjs';
import { workspaceEventStatements } from '../workspaces/events.mjs';
import { realmId } from '../realms/realm.mjs';
import { t, offeredBy, LANGUAGE_NAMES, useLocale } from '../i18n/index.mjs';

const FRESH_MS = 600000;
const freshMailbox = session => session.method === 'email' && freshSignIn(session);
const freshSignIn = session => session.auth_time * 1000 > Date.now() - FRESH_MS;
export const profileLanguages = env => offeredBy(env.REALM?.branding || {}).map(id => ({ id, label: LANGUAGE_NAMES[id] || id }));
export const readProfile = (env, session) => env.DB.prepare('SELECT email,display_name,email_verified,locale FROM users WHERE id=?')
    .bind(session.user_id).first();

export async function saveName(env, ctx, session, body) {
    const name = typeof body.display_name === 'string' ? body.display_name.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').trim() : '';
    invariant(name.length <= 100, 'invalid_request', 'Use at most 100 characters.');
    const before = await env.DB.prepare('SELECT display_name FROM users WHERE id=?').bind(session.user_id).first();
    if ((before?.display_name || null) !== (name || null))
        await env.DB.batch([env.DB.prepare('UPDATE users SET display_name=? WHERE id=?').bind(name || null, session.user_id),
            ...userEventStatements(env, session.user_id, 'user-updated', { fields: ['name'] })]);
    ctx.waitUntil(dispatchDeliveries(env).catch(() => audit(env, 'event_dispatch_failed', null, { pending: true })));
    await audit(env, 'profile_updated', session.user_id, { fields: ['display_name'] });
}

export async function saveLanguage(env, session, body) {
    const locale = body.locale === '' ? null : body.locale;
    invariant(locale === null || (typeof locale === 'string' && offeredBy(env.REALM?.branding || {}).includes(locale)), 'invalid_request', 'Choose a language from the list.');
    await env.DB.prepare('UPDATE users SET locale=? WHERE id=?').bind(locale, session.user_id).run();
    useLocale(env, { user: locale });
}

// With a second factor on the account, changing the address needs it too: mailbox control alone must not move it.
export async function requireFreshFactor(env, session) {
    if ((await confirmedFactors(env, session.user_id)).length)
        invariant(session.mfa_at && session.mfa_at > Date.now() - FRESH_MFA_MS, 'mfa_required', 'Enter a second-factor code at /mfa?next=/account, then try again within 10 minutes.', 403);
}
export async function startEmailChange(request, env, ctx, session, body) {
    // Proof at both ends: a fresh email link for the current address now, and a link to the new one below.
    invariant(freshMailbox(session), 'reauth_required', 'Changing your email needs an email-link sign-in in the last 10 minutes. Sign in with a link, then try again.', 403);
    await requireFreshFactor(env, session);
    invariant(!await isAdmin(env, session.email), 'access_denied', 'Administrator email addresses must be updated on the administrator roster first.', 403);
    invariant(await attempt(env, 'email-change:' + session.user_id, 5), 'rate_limit', 'Too many email changes. Try again in 15 minutes.', 429);
    const email = normalizeEmail(body.new_email);
    invariant(email !== session.email.toLowerCase(), 'invalid_request', 'That’s already your email. Enter a different address.');
    invariant(!await appSignInBarred(env, email), 'access_denied', 'That address is reserved for a platform administrator.', 403);
    const browser = cookies(request)[BROWSER_COOKIE];
    invariant(tokenShape(browser), 'browser_binding', 'Reload the account page and try again.', 403);
    invariant(env.EMAIL?.send && env.EMAIL_FROM, 'email_config', 'Email isn’t set up on this server, so the change can’t be confirmed. Contact the administrator.', 503);
    const message = { title: t(env, 'Confirmation link sent'), body: t(env, 'We sent a link to {email}. Open it in this browser within 15 minutes.', { email }) };
    // An address another account holds gets no email, and the answer is the same, so this reveals nothing.
    const held = await env.DB.prepare('SELECT 1 FROM users WHERE realm_id=? AND email=?').bind(env.REALM.id, email).first();
    if (held || !await limitEmail(env, email, request)) return message;
    const token = randomToken(), now = Date.now();
    await env.DB.batch([env.DB.prepare('DELETE FROM email_changes WHERE user_id=?').bind(session.user_id),
        env.DB.prepare('INSERT INTO email_changes(hash,user_id,new_email,browser_hash,expires_at) VALUES(?,?,?,?,?)').bind(await sha256(token), session.user_id, email, await sha256(browser), now + 900000)]);
    ctx.waitUntil(sendEmail(env, { kind: 'email_change_link', to: email, links: { link: `${env.ISSUER}/account/email/confirm?token=${token}` } })
        .catch(error => console.error(JSON.stringify({ type: 'email_change_failed', code: error?.code || 'send_failed' }))));
    notify(env, ctx, session.email, 'email_change_requested', { email });
    return message;
}
export async function deleteAccount(request, env, ctx, session, body) {
    invariant(typeof body.confirm_email === 'string' && body.confirm_email.trim().toLowerCase() === session.email.toLowerCase(), 'invalid_request', 'The email you typed doesn’t match this account. Type it exactly.');
    invariant(freshSignIn(session), 'reauth_required', 'Deleting your account needs a sign-in in the last 10 minutes. Sign in again, then try again.', 403);
    await requireFreshFactor(env, session);
    const id = session.user_id, realm = realmId(env), now = Date.now();
    const { results: memberships } = await env.DB.prepare(`SELECT w.id,w.kind,m.role,
        EXISTS(SELECT 1 FROM workspace_members o WHERE o.workspace_id=w.id AND o.user_id<>? AND o.role='owner') AS has_other_owner
        FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
        WHERE m.user_id=? AND w.realm_id=? AND w.status='active' ORDER BY w.id`).bind(id, id, realm).all();
    const { results: personalRows } = await env.DB.prepare(`SELECT id FROM workspaces
        WHERE personal_owner=? AND realm_id=? AND status='active' ORDER BY id`).bind(id, realm).all();
    invariant(!memberships.some(row => row.kind === 'team' && row.role === 'owner' && !row.has_other_owner),
        'last_owner', 'Make someone else an owner first.', 409);
    const teamIds = memberships.filter(row => row.kind === 'team').map(row => row.id);
    const personalIds = [...new Set([...memberships.filter(row => row.kind === 'personal').map(row => row.id), ...personalRows.map(row => row.id)])];
    if (personalIds.length) {
        const held = await env.DB.prepare(`SELECT 1 FROM workspace_holds
            WHERE workspace_id IN (SELECT value FROM json_each(?)) LIMIT 1`)
            .bind(JSON.stringify(personalIds)).first();
        invariant(!held, 'workspace_held', 'Your personal workspace is held and cannot be closed.', 409);
    }
    const allIds = [...new Set([...teamIds, ...personalIds])];
    const workspaceStatements = [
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
            THEN 1 ELSE 0 END`).bind(id, realm, id, realm, JSON.stringify(allIds), id, realm, JSON.stringify(personalIds), JSON.stringify(personalIds))
    ];
    for (const workspaceId of teamIds) {
        workspaceStatements.push(
            env.DB.prepare("UPDATE workspaces SET version=version+1 WHERE id=? AND status='active'").bind(workspaceId),
            env.DB.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?').bind(workspaceId, id),
            ...workspaceEventStatements(env, workspaceId, 'workspace-member-removed', { userId: id }),
            env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
                SELECT 'workspace-member-removed',?,?,json_object('sub',?,'source','account','version',version),?,realm_id
                FROM workspaces WHERE id=?`).bind(id, workspaceId, id, now, workspaceId)
        );
    }
    for (const workspaceId of personalIds) {
        workspaceStatements.push(
            env.DB.prepare("UPDATE workspaces SET status='closed',closed_at=?,version=version+1 WHERE id=? AND status='active'").bind(now, workspaceId),
            ...workspaceEventStatements(env, workspaceId, 'workspace-closed'),
            env.DB.prepare(`INSERT INTO audit(event,actor,target,detail,created,realm_id)
                SELECT 'workspace-closed',?,?,json_object('source','account','version',version),?,realm_id
                FROM workspaces WHERE id=?`).bind(id, workspaceId, now, workspaceId)
        );
    }
    // Ends identity and app sessions (back-channel), agent grants (revocation events) and every sign-in method.
    // The deletion event goes first: the statements after it remove the admissions that address it.
    try {
        await env.DB.batch([
            ...workspaceStatements,
            env.DB.prepare("DELETE FROM user_event_outbox WHERE user_id=? AND delivered_at IS NULL AND event='user-updated'").bind(id),
            ...userEventStatements(env, id, 'user-deleted'), ...endAccess(env, id), disableAccountableMachines(env, id, now),
            env.DB.prepare('DELETE FROM user_identities WHERE user_id=?').bind(id), env.DB.prepare('DELETE FROM user_passwords WHERE user_id=?').bind(id),
            env.DB.prepare('DELETE FROM mfa_factors WHERE user_id=?').bind(id), env.DB.prepare('DELETE FROM recovery_codes WHERE user_id=?').bind(id),
            env.DB.prepare('DELETE FROM webauthn_credentials WHERE user_id=?').bind(id),
            env.DB.prepare('DELETE FROM email_changes WHERE user_id=?').bind(id), env.DB.prepare('DELETE FROM seen_devices WHERE user_id=?').bind(id),
            forgetDevices(env, id), env.DB.prepare('DELETE FROM client_admissions WHERE user_id=?').bind(id),
            env.DB.prepare("UPDATE users SET status='deleted',display_name=NULL WHERE id=?").bind(id),
            env.DB.prepare("INSERT INTO audit(event,actor,target,detail,created,realm_id) VALUES('account_deleted',?,?,'{}',?,?)").bind(id, id, now, env.REALM.id)
        ]);
    } catch (error) {
        if ([error?.message, error?.cause?.message].some(m => typeof m === 'string' && m.includes('admin_assertions'))) {
            const held = await env.DB.prepare(`SELECT 1 FROM workspace_holds h JOIN workspaces w ON w.id=h.workspace_id
                WHERE w.personal_owner=? AND w.realm_id=? AND w.status='active' LIMIT 1`).bind(id, realm).first();
            invariant(!held, 'workspace_held', 'Your personal workspace is held and cannot be closed.', 409);
            invariant(false, 'last_owner', 'Workspace or permissions changed. Reload and try again.', 409);
        }
        throw error;
    }
    ctx.waitUntil(dispatchDeliveries(env).catch(() => audit(env, 'delete_dispatch_failed', null, { pending: true })));
    notify(env, ctx, session.email, 'account_deleted');
    return [cookie(SESSION_COOKIE, '', 0), cookie(CSRF_COOKIE, '', 0, false)];
}
