import { invariant } from '../lib/errors.mjs';
import { getClient } from '../oidc/clients.mjs';
import { requireMethod } from '../oidc/sign-in-methods.mjs';
import { agentSettings } from './settings.mjs';
import { resourceUrl, underPrefix } from './uris.mjs';
import { metadataUrl } from './metadata-http.mjs';
import { resolveAgent } from './registration.mjs';
import { realmId } from '../realms/realm.mjs';
import { workspaceClientSql } from '../workspaces/access.mjs';
export const catalogueHasScope = (settings, scope) => Object.hasOwn(settings.agent_scope_catalogue, scope);
export async function ownerOf(env, resource) {
    resourceUrl(resource);
    const { results } = await env.DB.prepare('SELECT * FROM clients WHERE realm_id=?').bind(realmId(env)).all();
    const owners = results.filter(app => agentSettings(app).agent_resource_prefixes.some(prefix => underPrefix(resource, prefix)));
    invariant(owners.length === 1, 'invalid_target', 'Resource must belong to exactly one registered app.');
    return owners[0];
}
export async function checkPolicy(env, values, session) {
    const app = await ownerOf(env, values.resource);
    invariant(!values.app_id || values.app_id === app.id, 'invalid_target', 'Resource owner changed.');
    const settings = agentSettings(app);
    invariant(settings.agent_access === 'on', 'access_denied', 'Agent access is disabled.', 403);
    const method = values.client_id?.startsWith('https://') ? 'metadata_document' : 'dynamic';
    invariant(settings.agent_registration_methods.includes(method), 'access_denied', 'Registration method is not allowed.', 403);
    // The allowlist narrows which client IDs may ask; it does not authenticate them. Only private_key_jwt does (S1).
    // Host entries match the full host, so an entry never admits another port on the same name (S9).
    if (settings.agent_allowlist.length) {
        invariant(method === 'metadata_document', 'access_denied', 'Agent is not allowlisted.', 403);
        const { url } = metadataUrl(values.client_id);
        invariant(settings.agent_allowlist.some(entry => entry === values.client_id || entry === url.host),
            'access_denied', 'Agent is not allowlisted.', 403);
    }
    const scopes = (values.scope || '').split(' ');
    invariant(scopes.length > 0 && new Set(scopes).size === scopes.length && scopes.every(scope => catalogueHasScope(settings, scope)), 'invalid_scope', 'Request scopes from the app catalogue.');
    const agent = await resolveAgent(env, values.client_id);
    // Network I/O has finished: reread owner settings before making a decision.
    const current = await getClient(env, app.id);
    invariant(current.workspaces === app.workspaces && current.product === app.product &&
        JSON.stringify(agentSettings(current)) === JSON.stringify(settings), 'access_denied', 'App policy changed. Start again.', 403);
    if (session) requireMethod(current, session.method, session.google_hd, true);
    return { app: current, agent, settings, method };
}

const registeredWorkspace = `SELECT w.id,w.name,w.status,wr.client_id FROM workspace_resources wr
    JOIN workspaces w ON w.id=wr.workspace_id
    WHERE wr.resource=? AND w.realm_id=?`;
const registeredAllowed = `registered.status='active' AND EXISTS(SELECT 1 FROM clients c
    WHERE c.id=? AND c.realm_id=? AND registered.client_id=c.id AND ${workspaceClientSql('c')}
    AND EXISTS(SELECT 1 FROM workspace_products p WHERE p.workspace_id=registered.id AND p.product=c.product))
    AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=registered.id AND m.user_id=?)`;
export function requireWorkspaceMember(allowed) {
    invariant(allowed, 'access_denied', 'Join this workspace before connecting an agent.', 403);
}
export async function consentResourceDetails(env, app, resource, userId) {
    const realm = realmId(env);
    const details = await env.DB.prepare(`WITH registered AS (${registeredWorkspace})
        SELECT (SELECT name FROM registered) AS workspaceName,
            NOT EXISTS(SELECT 1 FROM registered WHERE NOT (${registeredAllowed})) AS allowed,
            (SELECT wr.name FROM workspace_resources wr JOIN workspaces w ON w.id=wr.workspace_id
             WHERE wr.resource=? AND wr.client_id=? AND w.realm_id=?) AS resourceName`)
        .bind(resource, realm, app.id, realm, userId, resource, app.id, realm).first();
    requireWorkspaceMember(details.allowed === 1);
    return details;
}
// Consent must still be eligible when the request is consumed and the grant inserted.
export const workspaceConsentGuard = (env, app, resource, userId) => ({
    sql: `NOT EXISTS(SELECT 1 FROM (${registeredWorkspace}) registered WHERE NOT (${registeredAllowed}))`,
    args: [resource, realmId(env), app.id, realmId(env), userId]
});
