// Self-serve GDPR / CCPA account data export (GET /account/export).
// Returns only the signed-in user's own non-secret identity data; never queries or emits credentials, tokens, or hashes.
import { getSession } from '../auth/session.mjs';
import { appName } from '../branding/app-identity.mjs';
import { invariant } from '../lib/errors.mjs';
import { realmId } from '../realms/realm.mjs';
import { audit } from '../services/audit.mjs';

const iso = ms => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

function exportFilename(env) {
    const raw = String(env.REALM?.branding?.name || env.REALM?.display_name || 'imprim').toLowerCase();
    const slug = raw.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'imprim';
    return `${slug}-account-export.json`;
}

export async function exportAccount(request, env) {
    const session = await getSession(request, env);
    invariant(session, 'login_required', 'Sign in to an app first, then return to your account.', 401);
    const userId = session.user_id, realm = realmId(env), now = Date.now();
    const [user, workspaces, sessions, devices, totpFactors, passkeys, appAdmissions, agentGrants, recentAudit] = await Promise.all([
        env.DB.prepare('SELECT id,email,email_verified,display_name,locale,status,created FROM users WHERE id=? AND realm_id=?')
            .bind(userId, realm).first(),
        env.DB.prepare(`SELECT w.id AS workspace_id,w.name,w.kind,m.role,m.created AS joined_at
            FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
            WHERE m.user_id=? AND w.realm_id=? AND w.status='active'
            ORDER BY m.created ASC,w.id ASC LIMIT 200`).bind(userId, realm).all(),
        env.DB.prepare(`SELECT method,auth_time,last_seen,expires_at,device,location
            FROM sessions WHERE user_id=? AND expires_at>?
            ORDER BY auth_time DESC LIMIT 100`).bind(userId, now).all(),
        env.DB.prepare(`SELECT name,created,last_used,expires_at
            FROM trusted_devices WHERE user_id=? AND expires_at>?
            ORDER BY last_used DESC LIMIT 100`).bind(userId, now).all(),
        env.DB.prepare(`SELECT type,name,created,last_used
            FROM mfa_factors WHERE user_id=? AND confirmed=1
            ORDER BY created ASC`).bind(userId).all(),
        env.DB.prepare(`SELECT name,created,last_used
            FROM webauthn_credentials WHERE user_id=? AND realm_id=?
            ORDER BY created ASC`).bind(userId, realm).all(),
        env.DB.prepare(`SELECT ca.client_id,c.branding,ca.created,ca.last_signed_in
            FROM client_admissions ca JOIN clients c ON c.id=ca.client_id
            WHERE ca.user_id=? AND c.realm_id=?
            ORDER BY ca.created DESC LIMIT 100`).bind(userId, realm).all(),
        env.DB.prepare(`SELECT g.app_id,g.client_name,g.scope,g.resource,g.created,g.last_used,g.expires_at,g.revoked_at,g.label,c.branding
            FROM agent_grants g JOIN clients c ON c.id=g.app_id
            WHERE g.user_id=? AND c.realm_id=?
            ORDER BY g.created DESC LIMIT 100`).bind(userId, realm).all(),
        env.DB.prepare(`SELECT event,created
            FROM audit WHERE actor=? AND realm_id=?
            ORDER BY created DESC,id DESC LIMIT 100`).bind(userId, realm).all()
    ]);
    invariant(user, 'login_required', 'Sign in to an app first, then return to your account.', 401);

    const [apps, agents] = await Promise.all([
        Promise.all(appAdmissions.results.map(async row => ({
            kind: 'app',
            client_id: row.client_id,
            app_name: await appName(env, { id: row.client_id, branding: row.branding }),
            scopes: [],
            granted_at: iso(row.created),
            last_used_at: iso(row.last_signed_in)
        }))),
        Promise.all(agentGrants.results.map(async row => ({
            kind: 'agent',
            client_id: row.app_id,
            app_name: await appName(env, { id: row.app_id, branding: row.branding }),
            agent_name: row.label || row.client_name || null,
            resource: row.resource,
            scopes: row.scope ? row.scope.split(' ').filter(Boolean) : [],
            status: row.revoked_at !== null ? 'revoked' : row.expires_at <= now ? 'expired' : 'active',
            granted_at: iso(row.created),
            last_used_at: iso(row.last_used),
            expires_at: iso(row.expires_at)
        })))
    ]);

    const payload = {
        exported_at: iso(now),
        schema: 'imprim-account-export-v1',
        profile: {
            id: user.id,
            email: user.email,
            email_verified: user.email_verified === 1,
            display_name: user.display_name ?? null,
            locale: user.locale ?? null,
            status: user.status,
            created_at: iso(user.created)
        },
        workspaces: workspaces.results.map(row => ({
            workspace_id: row.workspace_id,
            name: row.name,
            kind: row.kind,
            role: row.role,
            joined_at: iso(row.joined_at)
        })),
        sessions: sessions.results.map(row => ({
            method: row.method,
            created_at: iso(row.auth_time * 1000),
            last_seen_at: iso(row.last_seen),
            expires_at: iso(row.expires_at),
            device: row.device || null,
            location: row.location || null
        })),
        devices: devices.results.map(row => ({
            name: row.name || null,
            created_at: iso(row.created),
            last_used_at: iso(row.last_used),
            expires_at: iso(row.expires_at)
        })),
        mfa_factors: [
            ...totpFactors.results.map(row => ({
                type: row.type,
                name: row.name || null,
                created_at: iso(row.created),
                last_used_at: iso(row.last_used)
            })),
            ...passkeys.results.map(row => ({
                type: 'passkey',
                name: row.name || null,
                created_at: iso(row.created),
                last_used_at: iso(row.last_used)
            }))
        ],
        app_grants: [...apps, ...agents],
        recent_audit: recentAudit.results.map(row => ({
            event: row.event,
            created_at: iso(row.created)
        }))
    };

    await audit(env, 'account_exported', userId, {});
    return new Response(JSON.stringify(payload, null, 2) + '\n', {
        status: 200,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-disposition': `attachment; filename="${exportFilename(env)}"`,
            'cache-control': 'no-store'
        }
    });
}
