// Token exchange (RFC 8693): app A turns an agent's access token for A into one for app B's resource, for the same
// person, with `act` recording the chain. B opts in by naming A and the most scopes A may obtain.
import { invariant } from '../lib/errors.mjs';
import { json } from '../lib/http.mjs';
import { ownerOf } from '../agents/policy.mjs';
import { agentSettings } from '../agents/settings.mjs';
import { signAgentJwt } from '../agents/grants.mjs';
import { realmId } from '../realms/realm.mjs';
import { workspaceClientSql } from '../workspaces/access.mjs';
import { localAccessToken, stillLive } from './endpoints.mjs';
export const TOKEN_EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange', ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const depth = act => act ? 1 + depth(act.act) : 0;
export async function exchangeToken(env, client, body) {
    invariant(body.subject_token_type === ACCESS_TOKEN_TYPE && (body.requested_token_type ?? ACCESS_TOKEN_TYPE) === ACCESS_TOKEN_TYPE, 'invalid_request', 'Exchange an access token for an access token.');
    invariant(body.actor_token === undefined, 'invalid_request', 'The authenticated app is the actor; actor_token is not used.');
    const subject = await localAccessToken(env, body.subject_token);
    invariant(subject && !subject.cnf, 'invalid_grant', 'The subject token is invalid, expired or sender-constrained.');
    // Only a person's delegated token can be exchanged: a service token never becomes a token for another app.
    invariant(typeof subject.grant_id === 'string' && !subject.grant_id.startsWith('service:'), 'invalid_grant', 'Service tokens cannot be exchanged.');
    // The exchanging app must be the audience the token was issued to.
    invariant((await ownerOf(env, subject.aud).catch(() => null))?.id === client.id, 'invalid_grant', 'Only the app a token was issued to can exchange it.');
    invariant(await stillLive(env, subject, client), 'invalid_grant', 'The grant behind the subject token is no longer live.');
    invariant(depth(subject.act) < 4, 'invalid_grant', 'The delegation chain is too long.');
    invariant(typeof body.resource === 'string', 'invalid_target', 'Exactly one resource is required.');
    const target = await ownerOf(env, body.resource);
    invariant(target.id !== client.id, 'invalid_target', 'Use the original token for your own resources.');
    const settings = agentSettings(target);
    invariant(settings.agent_access === 'on', 'access_denied', 'Agent access is disabled.', 403);
    invariant(target.agent_dpop !== 'required', 'invalid_target', 'The target app requires DPoP-bound tokens; exchanged tokens are bearer tokens.');
    const realm = realmId(env);
    if (subject.workspace_id !== undefined) {
        const ok = await env.DB.prepare(`SELECT 1 FROM clients c JOIN workspaces w ON w.realm_id=c.realm_id
            JOIN workspace_products p ON p.workspace_id=w.id AND p.product=c.product
            JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=?
            WHERE c.id=? AND c.realm_id=? AND w.id=? AND w.status='active' AND ${workspaceClientSql('c')}
            AND (EXISTS(SELECT 1 FROM workspace_resources wr WHERE wr.resource=? AND wr.workspace_id=w.id AND wr.client_id=c.id)
                OR (EXISTS(SELECT 1 FROM json_each(c.agent_workspace_resources) choice WHERE choice.value=?)
                    AND NOT EXISTS(SELECT 1 FROM workspace_resources wr WHERE wr.resource=? AND (wr.workspace_id<>w.id OR wr.client_id<>c.id))))`)
            .bind(subject.sub, target.id, realm, subject.workspace_id, body.resource, body.resource, body.resource).first();
        invariant(ok, 'invalid_target', 'That resource does not belong to this app.');
    } else {
        invariant(!settings.agent_workspace_resources.includes(body.resource), 'invalid_target', 'That resource does not belong to this app.');
        const ok = await env.DB.prepare(`SELECT NOT EXISTS(
            SELECT 1 FROM workspace_resources wr JOIN workspaces w ON w.id=wr.workspace_id
            WHERE wr.resource=? AND w.realm_id=?
            AND NOT (w.status='active' AND wr.client_id=? AND EXISTS(
                SELECT 1 FROM clients c JOIN workspace_products p ON p.workspace_id=w.id AND p.product=c.product
                WHERE c.id=? AND c.realm_id=w.realm_id AND ${workspaceClientSql('c')}
            ) AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=?))) AS allowed`)
            .bind(body.resource, realm, target.id, target.id, subject.sub).first();
        invariant(ok?.allowed === 1, 'access_denied', 'Join this workspace before connecting an agent.', 403);
    }
    const allowed = JSON.parse(target.token_exchange_from || '{}')[client.id];
    invariant(Array.isArray(allowed), 'unauthorized_client', 'The target app does not accept exchanges from this app.', 400);
    const catalogue = settings.agent_scope_catalogue;
    const asked = body.scope === undefined ? allowed : String(body.scope).split(' ');
    invariant(asked.length && new Set(asked).size === asked.length && asked.every(scope => allowed.includes(scope) && Object.hasOwn(catalogue, scope)), 'invalid_scope', 'Request scopes the target app allows this exchange.');
    const now = Math.floor(Date.now() / 1000), exp = Math.min(now + 60, subject.exp);
    invariant(exp > now, 'invalid_grant', 'The subject token has expired.');
    const act = { sub: `app:${client.id}`, client_id: client.id, ...(subject.act ? { act: subject.act } : {}) };
    const token = await signAgentJwt(env, { iss: env.ISSUER, aud: body.resource, sub: subject.sub, client_id: subject.client_id, grant_id: subject.grant_id,
        ...(subject.workspace_id === undefined ? {} : { workspace_id: subject.workspace_id }),
        ...(subject.grant_issued_at ? { grant_issued_at: subject.grant_issued_at } : {}), scope: asked.join(' '), act, jti: crypto.randomUUID(), iat: now, exp });
    return json({ access_token: token, issued_token_type: ACCESS_TOKEN_TYPE, token_type: 'Bearer', expires_in: exp - now, scope: asked.join(' ') });
}
