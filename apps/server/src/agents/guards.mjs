// SQL predicates fence policy/user changes between network validation and atomic credential issuance.
import { settingNames } from './settings.mjs';
import { scopedWorkspaceLiveSql, unscopedResourceLiveSql } from './workspace-choice.mjs';
import { workspaceClientSql } from '../workspaces/access.mjs';
const fields = [...settingNames, 'workspaces', 'product', 'sign_in_methods', 'google_hosted_domains', 'signup_policy', 'allowed_domains', 'mfa', 'mfa_trusted_device_days', 'agent_consent_mfa', 'agent_dpop'];
export const registeredResourceLiveSql = (grant, client) => `NOT EXISTS(
    SELECT 1 FROM workspace_resources wr JOIN workspaces w ON w.id=wr.workspace_id
    WHERE wr.resource=${grant}.resource AND w.realm_id=${client}.realm_id
    AND NOT (w.status='active' AND wr.client_id=${client}.id AND ${workspaceClientSql(client)}
        AND EXISTS(SELECT 1 FROM workspace_products p WHERE p.workspace_id=w.id AND p.product=${client}.product)
        AND EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=${grant}.user_id)))`;
export function policyGuard(app, resource) {
    return { sql: `EXISTS(SELECT 1 FROM clients policy WHERE policy.id=? AND ${fields.map(key => `policy.${key} IS ?`).join(' AND ')})
        AND NOT EXISTS(SELECT 1 FROM clients competing,json_each(competing.agent_resource_prefixes) prefix
            WHERE competing.id<>? AND competing.realm_id=? AND (prefix.value=? OR
                substr(?,1,length(prefix.value)+CASE WHEN substr(prefix.value,-1)='/' THEN 0 ELSE 1 END)=
                prefix.value||CASE WHEN substr(prefix.value,-1)='/' THEN '' ELSE '/' END))`,
        args: [app.id, ...fields.map(key => app[key]), app.id, app.realm_id, resource, resource] };
}
export function liveGrantGuard(grant, app, now, bound = null) {
    const policy = policyGuard(app, grant.resource);
    const workspaceLive = grant.workspace_id === null
        ? `(${unscopedResourceLiveSql('live', 'owner')}) AND (${registeredResourceLiveSql('live', 'owner')})`
        : scopedWorkspaceLiveSql('live', 'owner');
    // Atomic DPoP monotonicity fence: once live.dpop_jkt is set, neither Bearer (bound=null) nor another jkt can issue.
    const dpopFence = bound === null
        ? { sql: 'live.dpop_jkt IS NULL', args: [] }
        : { sql: '(live.dpop_jkt IS NULL OR live.dpop_jkt=?)', args: [bound] };
    return { sql: `EXISTS(SELECT 1 FROM agent_grants live JOIN users person ON person.id=live.user_id
        JOIN clients owner ON owner.id=live.app_id
        WHERE live.id=? AND live.revoked_at IS NULL AND live.expires_at>? AND person.status='active' AND person.merged_into IS NULL
        AND live.workspace_id IS ? AND ${dpopFence.sql} AND (${workspaceLive})) AND ?>? AND ${policy.sql}`,
        args: [grant.id, now, grant.workspace_id, ...dpopFence.args, grant.expires_at, now, ...policy.args] };
}
