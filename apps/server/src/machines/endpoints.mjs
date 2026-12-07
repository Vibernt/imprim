// RFC 7662 introspection, RFC 7009 revocation, and the app-side grant API. An app only ever sees or changes tokens
// and grants for resources it owns.
import { invariant } from '../lib/errors.mjs';
import { json, readBody, tokenShape, uniqueParams } from '../lib/http.mjs';
import { from64, b64url, sha256 } from '../lib/crypto.mjs';
import { authenticatedClient } from '../oidc/token.mjs';
import { jwksDocument } from '../oidc/keys.mjs';
import { ownerOf } from '../agents/policy.mjs';
import { resolveAgent } from '../agents/registration.mjs';
import { authenticateAgent } from '../agents/client-auth.mjs';
import { revokeGrant, queueRevocation } from '../agents/revocation.mjs';
import { resourceUrl } from '../agents/uris.mjs';
import { limitAddress } from '../auth/rate-limit.mjs';
import { realmId } from '../realms/realm.mjs';
import { scopedWorkspaceLiveSql, unscopedResourceLiveSql } from '../agents/workspace-choice.mjs';
import { registeredResourceLiveSql } from '../agents/guards.mjs';
import { revokeEndedWorkspaceGrant } from '../agents/workspace-revocation.mjs';
import { workspaceClientSql } from '../workspaces/access.mjs';
import { liveService, liveWorkspaceMachineResource } from './workspace-clients.mjs';
import { verifyDpop } from './dpop.mjs';
import { appAddressAllowedSql, liveAdmissionSql } from '../services/admission.mjs';
import { assertAttenuatedScopes, grantState } from '../agents/lifecycle.mjs';
// Verifies one of this realm's access tokens (at+jwt, ES256) without trusting anything the token says about keys.
export async function localAccessToken(env, token) {
    if (typeof token !== 'string' || token.length > 8192) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) return null;
    let header, claims;
    try { [header, claims] = parts.slice(0, 2).map(p => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(from64(p)))); } catch { return null; }
    if (header?.alg !== 'ES256' || header.typ !== 'at+jwt' || typeof header.kid !== 'string' || header.jku || header.jwk || header.x5u || header.crit) return null;
    const jwk = (await jwksDocument(env)).keys.find(key => key.kid === header.kid);
    if (!jwk) return null;
    try {
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, from64(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`))) return null;
    } catch { return null; }
    const now = Math.floor(Date.now() / 1000);
    if (claims?.iss !== env.ISSUER || typeof claims.aud !== 'string' || !Number.isInteger(claims.exp) || claims.exp <= now) return null;
    if (claims.workspace_id !== undefined && typeof claims.workspace_id !== 'string') return null;
    if (claims.accountable_sub !== undefined && typeof claims.accountable_sub !== 'string') return null;
    return claims;
}
export async function stillLive(env, claims, targetClient = null) {
    if (typeof claims.grant_id !== 'string') return false;
    if (claims.grant_id.startsWith('service:')) {
        const service = await liveService(env, claims.grant_id.slice(8));
        if (!service) return false;
        if (service.source === 'admin') return claims.workspace_id === undefined && claims.accountable_sub === undefined;
        return claims.workspace_id === service.workspace_id && claims.accountable_sub === service.accountable_user_id &&
            Boolean(await liveWorkspaceMachineResource(env, service, claims.aud));
    }
    const now = Date.now(), workspaceId = claims.workspace_id ?? null, realm = realmId(env);
    const workspaceLive = workspaceId === null
        ? `(${unscopedResourceLiveSql('g', 'owner')}) AND (${registeredResourceLiveSql('g', 'owner')})`
        : scopedWorkspaceLiveSql('g', 'owner');
    const admittedSql = `EXISTS(SELECT 1 FROM client_admissions a JOIN clients c ON c.id=a.client_id
        WHERE a.user_id=g.user_id AND a.client_id=g.app_id AND (${liveAdmissionSql})
        AND ${appAddressAllowedSql('c.realm_id', 'u.email')})`;
    const live = await env.DB.prepare(`SELECT g.app_id,g.created,g.expires_at,g.revoked_at,g.scope,g.dpop_jkt,
        owner.agent_access,owner.agent_max_grant_days,owner.agent_scope_catalogue,
        (${workspaceLive}) AS workspace_live, (${admittedSql}) AS admitted
        FROM agent_grants g JOIN users u ON u.id=g.user_id JOIN clients owner ON owner.id=g.app_id
        WHERE g.id=? AND g.revoked_at IS NULL AND g.expires_at>? AND u.status='active' AND u.merged_into IS NULL
        AND u.realm_id=? AND g.workspace_id IS ?`).bind(claims.grant_id, now, realm, workspaceId).first();
    if (live && !live.workspace_live && workspaceId !== null)
        await revokeEndedWorkspaceGrant(env, claims.grant_id, claims.sub, workspaceId, now);
    if (live?.workspace_live !== 1 || live.admitted !== 1) return false;
    if (live.agent_access !== 'on' || grantState(live, now, live.agent_max_grant_days) !== 'active') return false;
    // DPoP binding monotonicity: once bound, only tokens bound to the same jkt remain live (exchanged tokens have no cnf and are never from bound grants).
    if (live.dpop_jkt !== null && claims.cnf?.jkt !== live.dpop_jkt) return false;
    // Scope attenuation & active catalogue liveness check.
    if (!claims.act) {
        try {
            assertAttenuatedScopes(live.scope, claims.scope, { catalogue: JSON.parse(live.agent_scope_catalogue || '{}') });
        } catch {
            return false;
        }
    }
    if (targetClient && targetClient.id !== live.app_id) {
        if (targetClient.agent_access !== 'on') return false;
        try {
            const targetCatalogue = JSON.parse(targetClient.agent_scope_catalogue || '{}');
            assertAttenuatedScopes(Object.keys(targetCatalogue), claims.scope, { catalogue: targetCatalogue });
        } catch {
            return false;
        }
        if (workspaceId !== null) {
            const targetOk = await env.DB.prepare(`SELECT 1 FROM clients c JOIN workspaces w ON w.realm_id=c.realm_id
                JOIN workspace_products p ON p.workspace_id=w.id AND p.product=c.product
                JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=?
                WHERE c.id=? AND c.realm_id=? AND w.id=? AND w.status='active' AND ${workspaceClientSql('c')}
                AND (EXISTS(SELECT 1 FROM workspace_resources wr WHERE wr.resource=? AND wr.workspace_id=w.id AND wr.client_id=c.id)
                    OR (EXISTS(SELECT 1 FROM json_each(c.agent_workspace_resources) choice WHERE choice.value=?)
                        AND NOT EXISTS(SELECT 1 FROM workspace_resources wr WHERE wr.resource=? AND (wr.workspace_id<>w.id OR wr.client_id<>c.id))))`)
                .bind(claims.sub, targetClient.id, realm, workspaceId, claims.aud, claims.aud, claims.aud).first();
            return Boolean(targetOk);
        }
        const targetOk = await env.DB.prepare(`SELECT NOT EXISTS(
            SELECT 1 FROM json_each(c.agent_workspace_resources) choice WHERE choice.value=?)
            AND NOT EXISTS(SELECT 1 FROM workspace_resources wr JOIN workspaces w ON w.id=wr.workspace_id
                WHERE wr.resource=? AND w.realm_id=c.realm_id
                AND NOT (w.status='active' AND wr.client_id=c.id AND ${workspaceClientSql('c')}
                    AND EXISTS(SELECT 1 FROM workspace_products p WHERE p.workspace_id=w.id AND p.product=c.product)
                    AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=?))) AS allowed
            FROM clients c WHERE c.id=? AND c.realm_id=?`)
            .bind(claims.aud, claims.aud, claims.sub, targetClient.id, realm).first();
        return targetOk?.allowed === 1;
    }
    return true;
}
const owns = async (env, client, resource) => { try { return (await ownerOf(env, resource)).id === client.id; } catch { return false; } };
export async function introspect(request, env) {
    const body = await readBody(request, 'form'), client = await authenticatedClient(request, env, body, true);
    const claims = await localAccessToken(env, body.token);
    if (!claims || !await owns(env, client, claims.aud) || !await stillLive(env, claims, client)) return json({ active: false });
    const { iss, sub, aud, scope, client_id, grant_id, exp, iat, act, cnf, grant_issued_at, agent_assurance, workspace_id, accountable_sub } = claims;
    return json({ active: true, token_type: cnf ? 'DPoP' : 'Bearer', iss, sub, aud, scope, client_id, grant_id, exp, iat,
        ...(workspace_id === undefined ? {} : { workspace_id }),
        ...(accountable_sub === undefined ? {} : { accountable_sub }),
        ...(grant_issued_at ? { grant_issued_at } : {}), ...(agent_assurance ? { agent_assurance } : {}), ...(act ? { act } : {}), ...(cnf ? { cnf } : {}) });
}
// RFC 7009: always 200. An agent revokes its own grant (by refresh or access token); an app revokes grants on its
// own resources. Anything else is ignored without saying why.
export async function revoke(request, env, ctx) {
    const body = await readBody(request, 'form');
    let app = null;
    if (request.headers.has('authorization') || Object.hasOwn(body, 'client_secret'))
        app = await authenticatedClient(request, env, body, true, { post: true });
    else await limitAddress(env, request);
    let grant = null, direct = true;
    if (tokenShape(body.token)) {
        grant = await env.DB.prepare(`SELECT g.* FROM agent_refresh_tokens t
            JOIN agent_grants g ON g.id=t.grant_id JOIN clients c ON c.id=g.app_id
            WHERE t.hash=? AND c.realm_id=?`).bind(await sha256(body.token), realmId(env)).first();
    } else {
        const claims = await localAccessToken(env, body.token);
        if (claims && typeof claims.grant_id === 'string' && !claims.grant_id.startsWith('service:')) {
            grant = await env.DB.prepare(`SELECT g.* FROM agent_grants g JOIN clients c ON c.id=g.app_id
                WHERE g.id=? AND c.realm_id=?`).bind(claims.grant_id, realmId(env)).first();
            // An exchanged token (act) or one for another audience is not the agent's own: it revokes nothing.
            direct = !claims.act && grant?.resource === claims.aud;
        }
    }
    if (!grant || grant.revoked_at !== null) return new Response(null, { status: 200 });
    if (app) { if (grant.app_id !== app.id) return new Response(null, { status: 200 }); }
    else {
        if (grant.client_id !== body.client_id || !direct) return new Response(null, { status: 200 });
        await authenticateAgent(env, await resolveAgent(env, grant.client_id), body, '/revoke');
        // A DPoP-bound grant is revoked only with a proof from its key, so a stolen token cannot cut the agent off.
        if (grant.dpop_jkt && await verifyDpop(env, request, `${env.ISSUER}/revoke`) !== grant.dpop_jkt) return new Response(null, { status: 200 });
    }
    queueRevocation(env, ctx, await revokeGrant(env, grant.id, grant.user_id, app ? 'app_revoke' : 'agent_self_revoke'));
    return new Response(null, { status: 200 });
}
// GET /v1/grants?resource=…[&workspace_id=…][&sub=…][&limit=…][&cursor=…]: the live agent grants on one of this app's resources, newest
// first, a page at a time (a workspace admin's view). next_cursor is null on the last page.
// POST /v1/grants/revoke {grant_id}: revoke one, for example when a member leaves the workspace.
export const GRANTS_PAGE_MAX = 200;
const cursorOf = g => b64url(new TextEncoder().encode(JSON.stringify([g.created, g.id])));
function readCursor(value) {
    let position;
    try { position = JSON.parse(new TextDecoder().decode(from64(value))); } catch { position = null; }
    invariant(typeof value === 'string' && value.length <= 200 && Array.isArray(position) && position.length === 2 && Number.isSafeInteger(position[0]) &&
        typeof position[1] === 'string' && position[1].length <= 64, 'invalid_request', 'Invalid cursor.');
    return position;
}
export async function appGrants(request, env, ctx) {
    if (request.method === 'GET') {
        const query = uniqueParams(new URL(request.url).searchParams), client = await authenticatedClient(request, env, {}, true);
        resourceUrl(query.resource);
        invariant(await owns(env, client, query.resource), 'invalid_target', 'That resource does not belong to this app.', 403);
        invariant(query.limit === undefined || /^[1-9]\d{0,2}$/.test(query.limit) && Number(query.limit) <= GRANTS_PAGE_MAX, 'invalid_request', 'limit is 1 to {max}.', 400, { max: GRANTS_PAGE_MAX });
        invariant(query.sub === undefined || (query.sub.length > 0 && query.sub.length <= 200), 'invalid_request', 'Invalid sub.');
        const limit = Number(query.limit ?? GRANTS_PAGE_MAX), after = query.cursor === undefined ? null : readCursor(query.cursor);
        const list = env.DB.prepare(`SELECT id,user_id,client_id,client_name,registration_method,assurance,scope,created,last_used,expires_at,workspace_id FROM agent_grants
            WHERE app_id=? AND resource=? AND revoked_at IS NULL AND expires_at>? AND (? IS NULL OR user_id=?)
            AND (? IS NULL OR workspace_id=?)
            AND (? IS NULL OR created<? OR (created=? AND id<?)) ORDER BY created DESC, id DESC LIMIT ?`)
            .bind(client.id, query.resource, Date.now(), query.sub ?? null, query.sub ?? null, query.workspace_id ?? null,
                query.workspace_id ?? null, after?.[0] ?? null, after?.[0] ?? null, after?.[0] ?? null, after?.[1] ?? null, limit + 1);
        const { results } = await grantsPage(env, client, query.workspace_id, list);
        const page = results.slice(0, limit);
        return json({ grants: page.map(g => ({ grant_id: g.id, sub: g.user_id, agent: g.client_id, agent_name: g.client_name,
            agent_verified: g.registration_method === 'metadata_document', ...(g.assurance ? { agent_assurance: g.assurance } : {}),
            scope: g.scope, created: g.created, last_used: g.last_used, expires_at: g.expires_at, workspace_id: g.workspace_id })),
            next_cursor: results.length > limit ? cursorOf(page.at(-1)) : null });
    }
    const body = await readBody(request, 'form'), client = await authenticatedClient(request, env, body, true);
    invariant(typeof body.grant_id === 'string' && body.grant_id.length <= 64, 'invalid_request', 'grant_id required.');
    const grant = await env.DB.prepare('SELECT * FROM agent_grants WHERE id=? AND app_id=?').bind(body.grant_id, client.id).first();
    invariant(grant, 'not_found', 'Grant not found for this app.', 404);
    const event = await revokeGrant(env, grant.id, grant.user_id, 'app_revoke');
    queueRevocation(env, ctx, event);
    return json({ grant_id: grant.id, revoked: true });
}

async function grantsPage(env, client, workspaceId, list) {
    if (workspaceId === undefined) return list.all();
    const [workspace, page] = await env.DB.batch([
        env.DB.prepare(`SELECT 1 FROM workspaces w JOIN clients c ON c.realm_id=w.realm_id
            WHERE w.id=? AND c.id=? AND c.realm_id=? AND ${workspaceClientSql('c')}
            AND EXISTS(SELECT 1 FROM workspace_products p WHERE p.workspace_id=w.id AND p.product=c.product)`)
            .bind(workspaceId, client.id, realmId(env)),
        list
    ]);
    invariant(workspace.results.length === 1, 'not_found', 'Workspace not found.', 404);
    return page;
}
