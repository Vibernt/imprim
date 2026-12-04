// Offline configuration to reviewed SQL. Never registers a client or contacts a provider.
import { validateBranding } from '../apps/server/src/branding/tokens.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { validateSignInSettings } from '../apps/server/src/oidc/sign-in-methods.mjs';
import { validateAgentSettings, settingNames } from '../apps/server/src/agents/settings.mjs';
import { registeredUri } from '../apps/server/src/oidc/clients.mjs';
import { pointsToIssuerLogin } from '../apps/server/src/oidc/app-start.mjs';
import { validatePolicySettings, workspaceSettingNames } from '../apps/server/src/admin/clients.mjs';
import { operatorAudit, quote, realmIdShape } from './operator-sql.mjs';
// Include all console workspace settings, including join_workspaces, with the same validation and defaults.
const POLICY = ['mfa', 'mfa_trusted_device_days', 'agent_consent_mfa', 'agent_dpop', 'token_exchange_from', 'user_events', 'classic_oidc', 'id_token_signed_response_alg', 'agent_token_rate', ...workspaceSettingNames];
const sql = value => value === null ? 'NULL' : typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`;
const assert = (condition, message) => { if (!condition) throw new Error(message); };
export function clientSeedSql(config, { realm = 'default', issuer } = {}) {
    assert(realmIdShape(realm), 'Invalid realm id');
    if (issuer !== undefined) {
        let parsedIssuer;
        try { parsedIssuer = new URL(issuer); } catch { assert(false, 'Invalid issuer'); }
        assert(parsedIssuer.protocol === 'https:' && parsedIssuer.origin === issuer, 'Invalid issuer');
    }
    assert(config && typeof config === 'object' && !Array.isArray(config), 'Client configuration must be an object');
    const allowed = [...settingNames, ...POLICY,'id','secret_hash','redirect_uris','post_logout_uris','backchannel_uri','signup_policy','allowed_domains','branding','dev','listed','sign_in_methods','google_hosted_domains'];
    assert(Object.keys(config).every(key => allowed.includes(key)), 'Unknown client setting');
    assert(typeof config.id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(config.id), 'Invalid client id');
    assert(config.secret_hash === null || /^[a-f0-9]{64}$/.test(config.secret_hash || ''), 'Provide a SHA-256 secret_hash or explicit null for a public client');
    const { methods, domains } = validateSignInSettings(config.sign_in_methods, config.google_hosted_domains);
    const client = { realm_id: realm, id: config.id, secret_hash: config.secret_hash, redirect_uris: JSON.stringify(config.redirect_uris),
        post_logout_uris: JSON.stringify(config.post_logout_uris ?? []), backchannel_uri: config.backchannel_uri ?? null,
        signup_policy: config.signup_policy ?? 'invited', allowed_domains: JSON.stringify(config.allowed_domains ?? []),
        branding: JSON.stringify(config.branding ?? {}), dev: config.dev ?? 0,
        sign_in_methods: JSON.stringify(methods), google_hosted_domains: JSON.stringify(domains) };
    const agent = validateAgentSettings(Object.fromEntries(settingNames.filter(key => config[key] !== undefined).map(key => [key, config[key]])));
    for (const [key, value] of Object.entries(agent)) client[key] = typeof value === 'object' ? JSON.stringify(value) : value;
    assert(config.classic_oidc !== 'on' || config.secret_hash !== null, 'Classic OpenID Connect needs a confidential client');
    assert(['invited','open'].includes(client.signup_policy), 'Invalid signup_policy');
    assert([0,1].includes(client.dev), 'dev must be 0 or 1');
    assert(Array.isArray(config.redirect_uris) && config.redirect_uris.length > 0, 'At least one redirect URI required');
    assert(Array.isArray(config.post_logout_uris ?? []), 'post_logout_uris must be an array');
    for (const field of ['redirect_uris','post_logout_uris']) for (const uri of JSON.parse(client[field])) registeredUri(client, uri, field);
    // The same policy rules as the console; a missing value keeps the column default.
    try { validatePolicySettings(config, agent); } catch (error) { assert(false, `Invalid policy: ${error.message}`); }
    const guards = [];
    if (config.initiate_login_uri) {
        const startUrl = new URL(config.initiate_login_uri);
        if (issuer !== undefined)
            assert(!pointsToIssuerLogin(issuer, startUrl), 'Use the app’s own sign-in address. Imprim’s sign-in pages are reserved.');
        if (pointsToIssuerLogin(startUrl.origin, startUrl))
            guards.push(`INSERT INTO admin_assertions(ok) VALUES(NOT EXISTS(SELECT 1 FROM realms WHERE id=${sql(realm)} AND issuer=${sql(startUrl.origin)}));`);
    }
    if (Object.hasOwn(config, 'listed')) client.listed = Number(config.listed);
    for (const key of POLICY) if (config[key] !== undefined)
        client[key] = typeof config[key] === 'object' && !workspaceSettingNames.includes(key) ? JSON.stringify(config[key]) : config[key];
    validateSignInSettings(methods, config.allowed_domains ?? []);
    // The same branding rules as the console.
    try { validateBranding(config.branding, { app: true }); } catch (error) { assert(false, `Invalid branding: ${error.message}`); }
    if (client.backchannel_uri !== null) registeredUri({ redirect_uris: JSON.stringify([client.backchannel_uri]), dev: 0 }, client.backchannel_uri);
    const fields = Object.keys(config).filter(key => key !== 'id');
    return [
        '-- Review before applying. No upsert: an existing client requires a deliberate policy edit.',
        ...guards,
        `INSERT INTO clients(${Object.keys(client).join(',')}) VALUES(${Object.values(client).map(sql).join(',')});`,
        operatorAudit(quote(realm), 'admin_client_create', quote(client.id), { fields })
    ].join('\n') + '\n';
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const usage = 'Usage: node scripts/seed-client.mjs client.json [--realm <id>] [--issuer <url>] > client.sql';
        const args = process.argv.slice(2);
        let file, realm, issuer;
        for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            if (arg === '--realm') { assert(realm === undefined && i + 1 < args.length, usage); realm = args[++i]; }
            else if (arg === '--issuer') { assert(issuer === undefined && i + 1 < args.length, usage); issuer = args[++i]; }
            else { assert(!arg.startsWith('--') && file === undefined, usage); file = arg; }
        }
        assert(file !== undefined, usage);
        process.stdout.write(clientSeedSql(JSON.parse(readFileSync(file, 'utf8')), { realm: realm ?? 'default', issuer }));
    } catch (error) { console.error(error.message); process.exitCode = 1; }
}
