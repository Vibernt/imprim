import test from 'node:test';
import assert from 'node:assert/strict';
import { agentWorld, error, metadata, metadataId, resource } from './support/agents.mjs';
import { adminLogin } from './support/admin.mjs';
import { accountSession, change, csrf, problem, read } from './support/account-api.mjs';
import { ASSERTION, assertion, dpopKey, keyPair } from './support/machine-keys.mjs';
import { basic, begin, cookieJar, turnstile, world } from './support/world.mjs';
import { response as wsResponse, root as wsRoot, setup as wsSetup } from './support/workspaces.mjs';
import { machineWorld, resource as machineResource, choice as machineChoice } from './support/workspace-machines.mjs';
import { setup as choiceSetup, resource as choiceResource, target as choiceTarget, accessTokenType, claims as jwtClaims } from './support/agent-workspace-choice.mjs';
import { publicAddress } from '../apps/server/src/agents/metadata-http.mjs';
import { publicKey, authenticateAgent } from '../apps/server/src/agents/client-auth.mjs';
import { admitSession, ensureUser } from '../apps/server/src/services/admission.mjs';
import { claimMailbox, endAccess } from '../apps/server/src/services/access.mjs';
import { getClient } from '../apps/server/src/oidc/clients.mjs';
import { issueSession } from '../apps/server/src/auth/session.mjs';
import { signJwt } from '../apps/server/src/oidc/jwt.mjs';
import { sha256 } from '../apps/server/src/lib/crypto.mjs';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const claimsOf = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));

// --- 1. Closed / product-removed workspace resource bypass & allowlist URL validation ---

test('fix 1: closed or product-removed registered workspace resource blocks consent, refresh and introspection', async t => {
    const w = await agentWorld(t), db = w.env.DB.db;
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE clients SET workspaces='shared',product='notes' WHERE id='app';
        INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('ws1','default','team','Team One',0);
        INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws1','notes',0);
        INSERT INTO workspace_resources(resource,workspace_id,client_id,created) VALUES('${resource}','ws1','app',0);`);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws1',?,'member',0,0)").run(w.user.id);
    const { tokens } = await w.grant();

    // Closing workspace blocks both live grant refresh/introspection AND new consent for non-members/members.
    db.exec("UPDATE workspaces SET status='closed' WHERE id='ws1'");
    await error(await w.refresh(tokens.refresh_token), 'invalid_grant', 400);
    const intro = await (await w.form('/introspect', { token: tokens.access_token }, '', { authorization: basic() })).json();
    assert.deepEqual(intro, { active: false });
    const flowClosed = await w.start();
    assert.equal((await w.call(`/agent/consent?request_id=${flowClosed.id}`, { headers: { cookie: flowClosed.cookie } })).status, 403);
    await error(await w.approve(flowClosed), 'access_denied', 403);

    // Reopen workspace, remove product: consent and live grant still fail closed.
    db.exec("UPDATE workspaces SET status='active' WHERE id='ws1'; DELETE FROM workspace_products WHERE workspace_id='ws1'");
    await error(await w.refresh(tokens.refresh_token), 'invalid_grant', 400);
    const flowNoProd = await w.start();
    assert.equal((await w.call(`/agent/consent?request_id=${flowNoProd.id}`, { headers: { cookie: flowNoProd.cookie } })).status, 403);

    // Restore product, change wr.client_id to another app: fails closed.
    db.exec("INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws1','notes',0); UPDATE workspace_resources SET client_id='other'");
    await error(await w.refresh(tokens.refresh_token), 'invalid_grant', 400);
    const flowWrongClient = await w.start();
    assert.equal((await w.call(`/agent/consent?request_id=${flowWrongClient.id}`, { headers: { cookie: flowWrongClient.cookie } })).status, 403);

    // Restore wr.client_id='app': refresh works again!
    db.exec("UPDATE workspace_resources SET client_id='app'");
    assert.equal((await w.refresh(tokens.refresh_token)).status, 200);
});

test('fix 1: malformed client_id with non-empty agent_allowlist returns 400 invalid_client_metadata', async t => {
    const w = await agentWorld(t);
    w.env.DB.db.exec(`UPDATE clients SET agent_allowlist='["agent.example"]' WHERE id='app'`);
    const bad = await w.start({ client_id: 'https://[bad/client.json' });
    await error(bad.response, 'invalid_client_metadata', 400);
});

// --- 2. replayedCode key proof & realm scoping ---

test('fix 2: replayedCode requires matching client_id, key proof for private_key_jwt, and realm scoping', async t => {
    const w = await agentWorld(t), db = w.env.DB.db;
    const pair = await keyPair();
    w.network.document = { ...metadata, token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: [pair.jwk] } };
    const flow = await w.start();
    const approved = await w.approve(flow);
    const code = new URL(approved.headers.get('location')).searchParams.get('code');
    const redeemed = await w.form('/token', {
        grant_type: 'authorization_code', client_id: metadataId, resource, code,
        redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier,
        client_assertion_type: ASSERTION, client_assertion: await assertion(pair, metadataId)
    });
    assert.equal(redeemed.status, 200, await redeemed.clone().text());
    const grantId = claimsOf((await redeemed.json()).access_token).grant_id;

    // Replay with wrong client_id MUST NOT revoke the grant!
    await error(await w.form('/token', {
        grant_type: 'authorization_code', client_id: 'https://attacker.example/client.json', resource, code,
        redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier
    }), 'invalid_grant', 400);
    assert.equal(db.prepare('SELECT revoked_at FROM agent_grants WHERE id=?').get(grantId).revoked_at, null);

    // Replay with matching client_id but NO assertion MUST fail 401 and NOT revoke!
    await error(await w.form('/token', {
        grant_type: 'authorization_code', client_id: metadataId, resource, code,
        redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier
    }), 'invalid_client', 401);
    assert.equal(db.prepare('SELECT revoked_at FROM agent_grants WHERE id=?').get(grantId).revoked_at, null);

    // Replay with valid key proof revokes the grant and audits agent_code_replay.
    await error(await w.form('/token', {
        grant_type: 'authorization_code', client_id: metadataId, resource, code,
        redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier,
        client_assertion_type: ASSERTION, client_assertion: await assertion(pair, metadataId)
    }), 'invalid_grant', 400);
    assert.ok(db.prepare('SELECT revoked_at FROM agent_grants WHERE id=?').get(grantId).revoked_at);
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit WHERE event='agent_code_replay'").get().n, 1);

    // Cross-realm consumed code does NOT revoke foreign grant.
    db.exec(`INSERT INTO realms(id,issuer,display_name,created) VALUES('other-realm','https://other-id.example','Other',0);
        INSERT INTO clients(id,secret_hash,redirect_uris,signup_policy,sign_in_methods,realm_id)
        SELECT 'foreign-app',secret_hash,redirect_uris,signup_policy,sign_in_methods,'other-realm' FROM clients WHERE id='app';
        INSERT INTO agent_grants(id,client_id,client_name,registration_method,app_id,user_id,resource,scope,method,created,last_used,expires_at)
        VALUES('foreign-grant','agent_foreign','Foreign','dynamic','foreign-app','${w.user.id}','${resource}','read','email',0,0,${Date.now() + 60000});`);
    const foreignCode = 'f'.repeat(43);
    db.prepare('INSERT INTO agent_consumed_codes(hash,grant_id,expires_at) VALUES(?,?,?)')
        .run(await sha256(foreignCode), 'foreign-grant', Date.now() + 60000);
    await error(await w.form('/token', {
        grant_type: 'authorization_code', client_id: 'agent_foreign', resource, code: foreignCode,
        redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier
    }), 'invalid_grant', 400);
    assert.equal(db.prepare("SELECT revoked_at FROM agent_grants WHERE id='foreign-grant'").get().revoked_at, null);
});

// --- 3. Device-flow token polling admissionGuard ---

test('fix 3: device-flow token polling enforces live admissionGuard (stale workspace admission or platform admin refused)', async t => {
    const w = await agentWorld(t), db = w.env.DB.db;
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE clients SET workspaces='shared',product='notes',signup_policy='invited' WHERE id='app';
        INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('ws1','default','team','Team',0);
        INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws1','notes',0);
        DELETE FROM client_admissions;`);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws1',?,'member',0,0)").run(w.user.id);

    const startAndApproveDevice = async () => {
        const res = await w.form('/device_authorization', { client_id: metadataId, resource, scope: 'read' });
        const dev = await res.json();
        const b = await w.call('/device?user_code=' + dev.user_code, { headers: { cookie: w.cookie } });
        const reqId = new URL(b.headers.get('location')).searchParams.get('request_id');
        const jar = w.cookie + '; ' + cookieJar(b);
        assert.equal((await w.form('/agent/consent', { request_id: reqId, csrf: w.csrf, decision: 'approve', scope: 'read' }, jar)).status, 200);
        db.exec('UPDATE agent_devices SET next_poll=0');
        return () => w.form('/token', { client_id: metadataId, resource, grant_type: DEVICE_GRANT, device_code: dev.device_code });
    };

    const poll1 = await startAndApproveDevice();
    // Remove workspace membership leaving a stale source='workspace' client_admissions row.
    db.exec("DELETE FROM workspace_members WHERE workspace_id='ws1'");
    assert.equal(db.prepare("SELECT source FROM client_admissions WHERE client_id='app'").get().source, 'workspace');
    await error(await poll1(), 'invalid_grant', 400);

    // Restore membership, approve a second device, then promote user to platform admin before poll.
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws1',?,'member',0,0)").run(w.user.id);
    const poll2 = await startAndApproveDevice();
    db.prepare("INSERT INTO admins(realm_id,email,role,created) VALUES('default',?,'platform',0)").run(w.user.email);
    await error(await poll2(), 'invalid_grant', 400);

    // Remove platform admin -> poll succeeds!
    db.prepare('DELETE FROM admins WHERE email=?').run(w.user.email);
    db.exec('UPDATE agent_devices SET next_poll=0');
    assert.equal((await poll2()).status, 200);
});

// --- 4. Workspace-choice consent defaults for connecting a 2nd workspace ---

test('fix 4: workspace-choice consent defaults to keeping existing connections and unchecks cross-workspace inherited scopes', async t => {
    const w = await choiceSetup(t);
    w.addWorkspace('alpha', { name: 'Alpha' });
    w.addWorkspace('beta', { name: 'Beta' });
    const alphaGrantId = jwtClaims((await w.grant('alpha', { options: { scope: 'write' }, scope: ['write'] })).access_token).grant_id;

    // Request 'read' on workspace-choice resource while 'alpha' already holds 'write'.
    const flow = await w.start({ scope: 'read' });
    const html = await (await w.getConsent(flow)).text();
    const radios = [...html.matchAll(/name="replace" value="([^"]*)"( checked)?/g)].map(([, v, c]) => [v, Boolean(c)]);
    const scopes = [...html.matchAll(/name="scope" value="([^"]*)"( checked)?/g)].map(([, v, c]) => [v, Boolean(c)]);
    assert.deepEqual(radios, [[alphaGrantId, false], ['', true]]);
    assert.deepEqual(scopes, [['read', true], ['write', false]]);

    // Submitting with only the pre-checked defaults + selecting Workspace Beta succeeds on first click!
    const defaultReplace = radios.find(([, c]) => c)[0];
    const defaultScopes = scopes.filter(([, c]) => c).map(([v]) => v);
    const approved = await w.approve(flow, 'beta', { replace: defaultReplace, scope: defaultScopes });
    assert.equal(approved.status, 303, await approved.clone().text());
});

// --- 5. Product removal teardown & admission.mjs:85 permanent lockout fix ---

test('fix 5: product removal logs out losing members, deletes workspace admissions, disables product machines, and preserves other-workspace access', async t => {
    const w = await wsSetup(t);
    const owner = await w.actor('owner@example.com');
    const solo = await w.actor('solo@example.com');
    const multi = await w.actor('multi@example.com');
    const appAdmitted = await w.actor('app-admitted@example.com');
    const { workspace_id: ws1 } = await w.team(owner);
    const { workspace_id: ws2 } = await w.team(owner, { name: 'Second' });
    await w.addTasks(owner, ws1);
    await w.addTasks(owner, ws2);
    for (const p of [solo, multi, appAdmitted]) w.addMember(ws1, p, 'member');
    w.addMember(ws2, multi, 'member');

    const now = Date.now();
    for (const p of [owner, solo, multi]) {
        w.db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'other',?,'workspace')").run(p.id, now);
        w.db.prepare("INSERT INTO app_sessions(client_id,user_id,sid,created) VALUES('other',?,?,?)").run(p.id, p.session.sid, now);
    }
    w.db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'other',?,'app')").run(appAdmitted.id, now);
    w.db.prepare("INSERT INTO app_sessions(client_id,user_id,sid,created) VALUES('other',?,?,?)").run(appAdmitted.id, appAdmitted.session.sid, now);

    // Seed workspace service_clients for both 'app' (notes) and 'other' (tasks) on ws1.
    const pair = await keyPair();
    for (const [id, appId] of [['ws-00000000000000000001', 'app'], ['ws-00000000000000000002', 'other']]) {
        w.db.prepare(`INSERT INTO service_clients(id,realm_id,app_id,name,owner_email,jwks,scopes,resource_prefixes,status,source,workspace_id,accountable_user_id,expires_at,created,updated)
            VALUES(?,'default',?,'Bot','owner@example.com',?,'["read"]','[]','active','workspace',?,?,?,0,0)`)
            .run(id, appId, JSON.stringify({ keys: [pair.jwk] }), ws1, owner.id, now + 60000);
    }

    // Remove 'tasks' product from ws1.
    const otherOwner = await w.actor(owner.email, 'other');
    await wsResponse(await w.api('POST', wsRoot + '/' + ws1 + '/products', { add: [], remove: ['tasks'], actor_token: otherOwner.actor_token }, basic('other')));

    // solo lost tasks -> logged out, app_session deleted, workspace admission deleted.
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM client_admissions WHERE user_id=? AND client_id='other'").get(solo.id).n, 0);
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM app_sessions WHERE user_id=? AND client_id='other'").get(solo.id).n, 0);
    assert.equal(w.db.prepare("SELECT count(*) AS n FROM logout_outbox WHERE user_id=? AND client_id='other'").get(solo.id).n, 1);

    // owner and multi still reach tasks through ws2 -> preserved!
    for (const p of [owner, multi]) {
        assert.equal(w.db.prepare("SELECT count(*) AS n FROM client_admissions WHERE user_id=? AND client_id='other'").get(p.id).n, 1);
        assert.equal(w.db.prepare("SELECT count(*) AS n FROM app_sessions WHERE user_id=? AND client_id='other'").get(p.id).n, 1);
        assert.equal(w.db.prepare("SELECT count(*) AS n FROM logout_outbox WHERE user_id=? AND client_id='other'").get(p.id).n, 0);
    }

    // appAdmitted keeps their source='app' admission!
    assert.equal(w.db.prepare("SELECT source FROM client_admissions WHERE user_id=? AND client_id='other'").get(appAdmitted.id).source, 'app');

    // Workspace service_client for removed product 'other' disabled; 'app' (notes) stays active!
    assert.equal(w.db.prepare("SELECT status FROM service_clients WHERE id='ws-00000000000000000002'").get().status, 'disabled');
    assert.equal(w.db.prepare("SELECT status FROM service_clients WHERE id='ws-00000000000000000001'").get().status, 'active');
});

test('fix 5: stale source=workspace admission does not permanently lock out user (re-invitation, open upgrade, and outbox dispatch)', async t => {
    const w = await wsSetup(t);
    const queued = [];
    w.env.LOGOUT_QUEUE = { async send(msg) { queued.push(msg); } };
    const ctx = { waitUntil(p) { pending.push(p); } };
    const pending = [];
    w.env.CTX = ctx;
    const owner = await w.actor('owner@example.com');
    const person = await w.actor('person@example.com');
    const { workspace_id: ws1 } = await w.team(owner);
    w.db.exec("UPDATE clients SET signup_policy='invited' WHERE id='app'");
    // Seed a stale source='workspace' admission (person is not in any workspace!).
    w.db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'app',0,'workspace')").run(person.id);

    // Invite person to ws1 and call admitSession -> must succeed AND dispatch outbox!
    await wsResponse(await w.api('POST', wsRoot + '/' + ws1 + '/invitations', { email: person.email, role: 'member', actor_token: owner.actor_token }), 201);
    await w.drain();
    queued.length = 0;
    const appClient = await getClient(w.env, 'app');
    await admitSession(w.env, appClient, person.session);
    await Promise.all(pending.splice(0));
    assert.equal(w.db.prepare('SELECT role FROM workspace_members WHERE workspace_id=? AND user_id=?').get(ws1, person.id).role, 'member');
    assert.ok(queued.some(e => e.type === 'workspace_event'), 'acceptance dispatched workspace event immediately');

    // Now test stale workspace admission upgrading to source='app' when app policy admits (open).
    const person2 = await w.actor('person2@example.com');
    w.db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'app',0,'workspace')").run(person2.id);
    w.db.exec("UPDATE clients SET signup_policy='open' WHERE id='app'");
    await admitSession(w.env, await getClient(w.env, 'app'), person2.session);
    assert.equal(w.db.prepare("SELECT source FROM client_admissions WHERE user_id=? AND client_id='app'").get(person2.id).source, 'app');

    // Also test stale workspace admission upgrading to source='app' when app switches to workspaces='app'.
    const person3 = await w.actor('person3@example.com');
    w.db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'app',0,'workspace')").run(person3.id);
    w.db.exec("UPDATE clients SET workspaces='app' WHERE id='app'");
    await admitSession(w.env, await getClient(w.env, 'app'), person3.session);
    assert.equal(w.db.prepare("SELECT source FROM client_admissions WHERE user_id=? AND client_id='app'").get(person3.id).source, 'app');
});

// --- 6. Immediate outbox dispatch, O(1) closeWorkspace, invitation email failure audit ---

test('fix 6: workspace writes dispatch outbox immediately, close disables machines, and failed invite email audits', async t => {
    const w = await wsSetup(t);
    const queued = [];
    w.env.LOGOUT_QUEUE = { async send(msg) { queued.push(msg); } };
    const owner = await w.actor('owner@example.com');
    const { workspace_id: id } = await w.team(owner);
    await w.drain();
    assert.ok(queued.length >= 1 && queued.every(m => m.type === 'workspace_event'));

    // Email delivery failure in background ctx.waitUntil records workspace_invitation_email_failed audit event.
    w.env.EMAIL.send = async () => { throw new Error('SMTP down'); };
    await wsResponse(await w.api('POST', wsRoot + '/' + id + '/invitations', { email: 'guest@example.com', role: 'member', actor_token: owner.actor_token }), 201);
    await w.drain();
    const failAudit = w.db.prepare("SELECT detail FROM audit WHERE event='workspace_invitation_email_failed'").all();
    assert.equal(failAudit.length, 1);

    // Queue outage during workspace write does not fail the write.
    w.env.LOGOUT_QUEUE = { async send() { throw new Error('Queue down'); } };
    const pair = await keyPair();
    w.db.prepare(`INSERT INTO service_clients(id,realm_id,app_id,name,owner_email,jwks,scopes,resource_prefixes,status,source,workspace_id,accountable_user_id,expires_at,created,updated)
        VALUES('ws-00000000000000000003','default','app','Bot','owner@example.com',?,'["read"]','[]','active','workspace',?,?,?,0,0)`)
        .run(JSON.stringify({ keys: [pair.jwk] }), id, owner.id, Date.now() + 60000);
    const closed = await wsResponse(await w.api('POST', wsRoot + '/' + id + '/close', { actor_token: owner.actor_token }));
    await w.drain();
    assert.equal(closed.status, 'closed');
    assert.equal(w.db.prepare("SELECT status FROM service_clients WHERE id='ws-00000000000000000003'").get().status, 'disabled');
});

// --- 7. Token Exchange, /revoke, /introspect, Machine approval/account/service-token/DPoP, access.mjs ---

test('fix 7: token exchange enforces target agent_access, workspace/product/resource alignment, and /introspect checks target workspace liveness', async t => {
    const w = await choiceSetup(t);
    w.addWorkspace('ws1', { name: 'WS1', role: 'owner' });
    w.addWorkspace('ws2', { name: 'WS2', role: 'owner' });
    const tokens = await w.grant('ws1');
    const exchange = (res = choiceTarget, subj = tokens.access_token) => w.form('/token', {
        grant_type: EXCHANGE_GRANT, subject_token: subj, subject_token_type: accessTokenType, resource: res
    }, '', { authorization: basic() });

    // Target agent_access='off' refused.
    w.db.exec("UPDATE clients SET agent_access='off' WHERE id='other'");
    await error(await exchange(), 'access_denied', 403);
    w.db.exec("UPDATE clients SET agent_access='on' WHERE id='other'");

    // Target workspaces='app' refused for workspace-scoped subject.
    w.db.exec("UPDATE clients SET workspaces='app' WHERE id='other'");
    await error(await exchange(), 'invalid_target', 400);
    w.db.exec("UPDATE clients SET workspaces='shared',product='tasks' WHERE id='other'");
    // ws1 does not use 'tasks' -> refused.
    await error(await exchange(), 'invalid_target', 400);

    // Add 'tasks' to ws1 -> exchange succeeds!
    w.db.exec("INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws1','tasks',0)");
    const okRes = await exchange();
    assert.equal(okRes.status, 200, await okRes.clone().text());
    const exchanged = (await okRes.json()).access_token;
    assert.equal((await w.introspect(exchanged, 'other')).active, true);

    // Target resource registered to a DIFFERENT workspace (ws2) -> refused!
    w.db.exec("INSERT INTO workspace_resources(resource,workspace_id,client_id,created) VALUES('https://other.example/w/ws2','ws2','other',0)");
    await error(await exchange('https://other.example/w/ws2'), 'invalid_target', 400);

    // Removing 'tasks' from ws1 makes /introspect on target return inactive even though source ('notes') is still active!
    w.db.exec("DELETE FROM workspace_products WHERE workspace_id='ws1' AND product='tasks'");
    assert.deepEqual(await w.introspect(exchanged, 'other'), { active: false });
    assert.equal((await w.introspect(tokens.access_token, 'app')).active, true);

    // Unscoped subject token exchanged into a registered workspace_resources requires membership!
    w.db.exec("INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws2','tasks',0)");
    const unscoped = await w.grant(undefined, { options: { resource: 'https://app.example/w/team-one/mcp' } });
    // Cannot exchange unscoped token into workspace-choice resource on target.
    await error(await exchange(choiceTarget, unscoped.access_token), 'invalid_target', 400);
    // User is a member of ws2 -> exchange into ws2 registered resource succeeds.
    assert.equal((await exchange('https://other.example/w/ws2', unscoped.access_token)).status, 200);
    // Remove user from ws2 -> exchange refused!
    w.db.exec("DELETE FROM workspace_members WHERE workspace_id='ws2'");
    await error(await exchange('https://other.example/w/ws2', unscoped.access_token), 'access_denied', 403);
});

test('fix 7: /revoke supports client_secret_post and scopes refresh tokens by realm', async t => {
    const w = await agentWorld(t), db = w.env.DB.db;
    const { tokens } = await w.grant();
    const grantId = claimsOf(tokens.access_token).grant_id;

    // Conflicting Basic + client_secret rejected 401.
    assert.equal((await w.form('/revoke', { token: tokens.refresh_token, client_id: 'app', client_secret: 'secret' }, '', { authorization: basic() })).status, 401);

    // client_secret_post revokes grant cleanly.
    const revoked = await w.form('/revoke', { token: tokens.refresh_token, client_id: 'app', client_secret: 'secret' });
    assert.equal(revoked.status, 200);
    assert.ok(db.prepare('SELECT revoked_at FROM agent_grants WHERE id=?').get(grantId).revoked_at);

    // Foreign-realm refresh token is NOT revoked from default realm.
    const rawRefresh = 'r'.repeat(43);
    db.exec(`INSERT INTO realms(id,issuer,display_name,created) VALUES('foreign','https://foreign.example','Foreign',0);
        INSERT INTO clients(id,secret_hash,redirect_uris,signup_policy,sign_in_methods,realm_id)
        SELECT 'foreign-app',secret_hash,redirect_uris,signup_policy,sign_in_methods,'foreign' FROM clients WHERE id='app';
        INSERT INTO agent_grants(id,client_id,client_name,registration_method,app_id,user_id,resource,scope,method,created,last_used,expires_at)
        VALUES('foreign-g','${metadataId}','Agent','metadata_document','foreign-app','${w.user.id}','${resource}','read','email',0,0,${Date.now() + 60000});`);
    db.prepare('INSERT INTO agent_refresh_tokens(hash,grant_id,created) VALUES(?,?,0)').run(await sha256(rawRefresh), 'foreign-g');
    assert.equal((await w.form('/revoke', { token: rawRefresh, client_id: metadataId })).status, 200);
    assert.equal(db.prepare("SELECT revoked_at FROM agent_grants WHERE id='foreign-g'").get().revoked_at, null);
});

test('fix 7: machine approval enforces sign_in_methods, account renew enforces agent_access and fresh MFA, service-token enforces DPoP, and DPoP rejects all private JWK params', async t => {
    const w = await machineWorld(t);
    const { request_id: reqId } = await w.create();

    // Disallow owner's sign-in method ('email') on app -> approval GET & POST fail 403!
    w.db.exec("UPDATE clients SET sign_in_methods='[\"github\"]' WHERE id='app'");
    assert.equal((await w.view(reqId)).status, 403);
    await problem(await w.submit(reqId), 403, 'access_denied');
    w.db.exec("UPDATE clients SET sign_in_methods='[\"email\"]' WHERE id='app'");

    const clientId = await w.approve();

    // Turning agent_access='off' stops live workspace machine token issuance, introspection, and account renew!
    w.db.exec("UPDATE clients SET agent_access='off' WHERE id='app'");
    await problem(await w.token(clientId), 401, 'invalid_client');
    await problem(await change(w, 'machine-clients/renew', { client_id: clientId }, w.owner.cookie), 400, 'invalid_request');
    w.db.exec("UPDATE clients SET agent_access='on' WHERE id='app'");

    // Account renew requires fresh MFA when agent_consent_mfa='required' or mfa='required'.
    w.db.exec("UPDATE clients SET agent_consent_mfa='required' WHERE id='app'");
    await problem(await change(w, 'machine-clients/renew', { client_id: clientId }, w.owner.cookie), 403, 'mfa_required');
    // Stale MFA (> 15 min) still refused.
    w.db.prepare('UPDATE sessions SET mfa_at=? WHERE user_id=?').run(Date.now() - 20 * 60000, w.owner.user.id);
    await problem(await change(w, 'machine-clients/renew', { client_id: clientId }, w.owner.cookie), 403, 'mfa_required');
    // Fresh MFA succeeds!
    w.db.prepare('UPDATE sessions SET mfa_at=? WHERE user_id=?').run(Date.now(), w.owner.user.id);
    assert.equal((await change(w, 'machine-clients/renew', { client_id: clientId }, w.owner.cookie)).status, 200);
    w.db.exec("UPDATE clients SET agent_consent_mfa='off' WHERE id='app'");

    // service-token enforces app.agent_dpop === 'required'.
    w.db.exec("UPDATE clients SET agent_dpop='required' WHERE id='app'");
    await problem(await w.token(clientId), 400, 'invalid_dpop_proof');
    const key = await dpopKey();
    assert.equal((await w.token(clientId, machineResource, { dpop: await key.proof() })).status, 200);

    // DPoP rejects ALL private JWK parameters (including empty string qi: '').
    for (const param of ['q', 'dp', 'dq', 'qi', 'oth']) {
        const badProof = await key.proof({ header: { jwk: { ...key.jwk, [param]: '' } } });
        await problem(await w.token(clientId, machineResource, { dpop: badProof }), 400, 'invalid_dpop_proof');
    }

    // DPoP future iat stores (min(iat, now+60) + 365) * 1000 so replay tombstone covers full acceptance window.
    const futureIat = Math.floor(Date.now() / 1000) + 50;
    const futureProof = await key.proof({ iat: futureIat });
    assert.equal((await w.token(clientId, machineResource, { dpop: futureProof })).status, 200);
    const maxExp = w.db.prepare('SELECT max(expires_at) AS exp FROM dpop_proofs').get().exp;
    assert.equal(maxExp, (futureIat + 365) * 1000);
});

test('fix 7: demoting/removing accountable user, endAccess, and claimMailbox disable workspace service_clients and clear MFA/devices', async t => {
    const w = await wsSetup(t);
    const owner = await w.actor('owner@example.com');
    const admin1 = await w.actor('admin1@example.com');
    const admin2 = await w.actor('admin2@example.com');
    const { workspace_id: id } = await w.team(owner);
    w.addMember(id, admin1, 'admin');
    w.addMember(id, admin2, 'admin');
    const pair = await keyPair();
    const seedBot = (botId, userId) => w.db.prepare(`INSERT INTO service_clients(id,realm_id,app_id,name,owner_email,jwks,scopes,resource_prefixes,status,source,workspace_id,accountable_user_id,expires_at,created,updated)
        VALUES(?,'default','app','Bot','u@example.com',?,'["read"]','[]','active','workspace',?,?,?,0,0)`)
        .run(botId, JSON.stringify({ keys: [pair.jwk] }), id, userId, Date.now() + 60000);

    seedBot('ws-10000000000000000001', admin1.id);
    seedBot('ws-10000000000000000002', admin2.id);
    seedBot('ws-10000000000000000003', owner.id);

    // Demoting admin1 to member disables their workspace machine client.
    await wsResponse(await w.api('POST', wsRoot + '/' + id + '/members/' + admin1.id, { role: 'member', actor_token: owner.actor_token }));
    assert.equal(w.db.prepare("SELECT status FROM service_clients WHERE id='ws-10000000000000000001'").get().status, 'disabled');

    // Removing admin2 disables their workspace machine client.
    await wsResponse(await w.api('DELETE', wsRoot + '/' + id + '/members/' + admin2.id, { actor_token: owner.actor_token }));
    assert.equal(w.db.prepare("SELECT status FROM service_clients WHERE id='ws-10000000000000000002'").get().status, 'disabled');

    // claimMailbox deletes mfa_factors, recovery_codes, trusted_devices, disables service_clients, and flushes outbox!
    const queued = [], pending = [];
    w.env.LOGOUT_QUEUE = { async send(msg) { queued.push(msg); } };
    w.env.CTX = { waitUntil(p) { pending.push(p); } };
    w.db.prepare('UPDATE users SET email_verified=0 WHERE id=?').run(owner.id);
    w.db.prepare("INSERT INTO app_sessions(client_id,user_id,sid,created) VALUES('app',?,?,?)").run(owner.id, owner.session.sid, Date.now());
    w.db.prepare("INSERT INTO mfa_factors(id,user_id,type,name,sealed_secret,confirmed,created) VALUES('f1',?,'totp','T','sec',1,0)").run(owner.id);
    w.db.prepare("INSERT INTO recovery_codes(user_id,hash,created) VALUES(?,'rc1',0)").run(owner.id);
    w.db.prepare("INSERT INTO trusted_devices(hash,user_id,client_id,name,created,last_used,expires_at) VALUES('td1',?,'app','B',0,0,?)").run(owner.id, Date.now() + 60000);
    await claimMailbox(w.env, { id: owner.id, email_verified: 0 });
    await Promise.all(pending);
    assert.equal(w.db.prepare("SELECT status FROM service_clients WHERE id='ws-10000000000000000003'").get().status, 'disabled');
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM mfa_factors WHERE user_id=?').get(owner.id).n, 0);
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM recovery_codes WHERE user_id=?').get(owner.id).n, 0);
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM trusted_devices WHERE user_id=?').get(owner.id).n, 0);
    assert.ok(queued.some(m => m.type === 'human_logout'));

    // Direct endAccess leaves workspace service_clients active (so block+unblock and merge survivors preserve approved machines);
    // permanent disables run via disableAccountableMachines (delete, merge source, claimMailbox).
    seedBot('ws-10000000000000000004', owner.id);
    await w.env.DB.batch(endAccess(w.env, owner.id));
    assert.equal(w.db.prepare("SELECT status FROM service_clients WHERE id='ws-10000000000000000004'").get().status, 'active');
});

// --- 8. App-delegated realmAdmin MFA/role tightening & Admin Console owner recovery ---

test('fix 8: app-delegated realmAdmin refuses platform roster and non-MFA sessions', async t => {
    const w = await wsSetup(t);
    const owner = await w.actor('owner@example.com');
    const { workspace_id: id } = await w.team(owner);
    w.db.exec("UPDATE clients SET workspace_admin='on' WHERE id='other'");

    // Platform admin WITH MFA is STILL refused for close and product changes!
    const plat = await w.actor('admin@example.com', 'app', { mfa: true });
    const platOther = await w.actor('admin@example.com', 'other', { mfa: true });
    await error(await w.api('POST', wsRoot + '/' + id + '/close', { actor_token: plat.actor_token, confirm: 'Team' }), 'access_denied', 403);
    await error(await w.api('POST', wsRoot + '/' + id + '/products', { add: ['tasks'], remove: [], actor_token: platOther.actor_token }, basic('other')), 'not_found', 404);

    // Realm admin WITHOUT MFA gets explicit 403 mfa_required telling them to confirm their second factor!
    w.db.exec("UPDATE admins SET role='realm' WHERE email='admin@example.com'");
    const noMfa = await w.actor('admin@example.com', 'app', { mfa: false });
    const noMfaOther = await w.actor('admin@example.com', 'other', { mfa: false });
    const closeRes = await w.api('POST', wsRoot + '/' + id + '/close', { actor_token: noMfa.actor_token, confirm: 'Team' });
    assert.match((await closeRes.clone().json()).error_description, /second factor/i);
    await error(closeRes, 'mfa_required', 403);
    const prodRes = await w.api('POST', wsRoot + '/' + id + '/products', { add: ['tasks'], remove: [], actor_token: noMfaOther.actor_token }, basic('other'));
    assert.match((await prodRes.clone().json()).error_description, /second factor/i);
    await error(prodRes, 'mfa_required', 403);

    // Realm admin WITH MFA succeeds!
    const withMfaOther = await w.actor('admin@example.com', 'other', { mfa: true });
    assert.deepEqual((await wsResponse(await w.api('POST', wsRoot + '/' + id + '/products', { add: ['tasks'], remove: [], actor_token: withMfaOther.actor_token }, basic('other')))).products, ['notes', 'tasks']);
    const withMfa = await w.actor('admin@example.com', 'app', { mfa: true });
    assert.equal((await wsResponse(await w.api('POST', wsRoot + '/' + id + '/close', { actor_token: withMfa.actor_token, confirm: 'Team' }))).status, 'closed');
});

test('fix 8: admin console can recover stranded or unjoined team workspaces when no active owner remains', async t => {
    turnstile(t);
    const w = await world(t), db = w.env.DB.db;
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE admins SET role='realm';
        UPDATE clients SET workspaces='shared',product='notes',initiate_login_uri='https://app.example/start',backchannel_uri='https://app.example/events' WHERE id='app';`);
    const admin = await adminLogin(w);

    // 1. Unjoined workspace created in Admin Console (0 members): admin can re-invite an owner!
    const unjoinedRes = await admin.post('workspaces', { name: 'Unjoined', products: ['notes'], first_owner_email: 'first@example.com' });
    assert.equal(unjoinedRes.status, 200, await unjoinedRes.clone().text());
    const { workspace_id: unjoinedId } = await unjoinedRes.json();
    const reinvite = await admin.post(`workspaces/${unjoinedId}/invite`, { email: 'second@example.com', role: 'owner' });
    assert.equal(reinvite.status, 200, await reinvite.clone().text());

    // 2. Stranded team workspace whose sole owner was deleted: admin can promote active member to owner AND remove deleted owner!
    const strandedRes = await admin.post('workspaces', { name: 'Stranded', products: ['notes'], first_owner_email: 'admin@example.com' });
    const { workspace_id: strandedId } = await strandedRes.json();
    const doomed = await ensureUser(w.env, 'doomed@example.com');
    const survivor = await ensureUser(w.env, 'survivor@example.com');
    db.prepare("DELETE FROM workspace_members WHERE workspace_id=?").run(strandedId);
    db.prepare("INSERT INTO workspace_members VALUES(?,?,'owner',0,0)").run(strandedId, doomed.id);
    db.prepare("INSERT INTO workspace_members VALUES(?,?,'member',0,0)").run(strandedId, survivor.id);

    // While doomed is active, admin (non-owner) cannot promote survivor or invite owner or remove doomed.
    assert.equal((await admin.post(`workspaces/${strandedId}/role`, { sub: survivor.id, role: 'owner' })).status, 403);
    assert.equal((await admin.post(`workspaces/${strandedId}/invite`, { email: 'new@example.com', role: 'owner' })).status, 403);
    assert.equal((await admin.post(`workspaces/${strandedId}/remove-member`, { sub: doomed.id })).status, 409);

    // Delete doomed -> no active owner remains -> admin can promote survivor AND remove doomed!
    db.prepare("UPDATE users SET status='deleted' WHERE id=?").run(doomed.id);
    assert.equal((await admin.post(`workspaces/${strandedId}/remove-member`, { sub: doomed.id })).status, 200);
    assert.equal((await admin.post(`workspaces/${strandedId}/role`, { sub: survivor.id, role: 'owner' })).status, 200);
    assert.equal(db.prepare('SELECT role FROM workspace_members WHERE workspace_id=? AND user_id=?').get(strandedId, survivor.id).role, 'owner');
});

test('fix 8: Workspace not found is localized on account workspace routes', async t => {
    const w = await wsSetup(t);
    const person = await accountSession(w, 'person@example.com');
    const res = await w.call('/v1/account/workspaces/missing', { headers: { cookie: person.cookie, 'accept-language': 'fr' } });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error_description, 'Espace de travail introuvable.');
});

// --- 9. Agent account localization, metadata HTTP, registration, client-auth, workspace join ---

test('fix 9: agents account localizes approved_device and approved_location', async t => {
    const w = await agentWorld(t);
    const flow = await w.start();
    const approved = await w.form('/agent/consent', { request_id: flow.id, csrf: w.csrf, decision: 'approve', scope: 'read' }, flow.cookie, {
        'user-agent': 'Mozilla/5.0 (X11; Linux) Firefox/126.0', 'cf-ipcountry': 'DE'
    });
    assert.equal(approved.status, 303);
    const fr = await (await w.call('/v1/account/agents', { headers: { cookie: w.cookie, 'accept-language': 'fr' } })).json();
    assert.equal(fr.agents[0].approved_device, 'Firefox sur Linux');
    assert.equal(fr.agents[0].approved_location, 'Allemagne');
});

test('fix 9: metadata-http handles uppercase Content-Type and rejects leading-zero IPv6 special ranges', async t => {
    for (const addr of ['2001:0db8::1', '2001:0DB8::1', '2001:0000::1', '2001:0002::1', '2001:0010::1', '2001:002f::1', '2002:0001::1', '3fff::1', '3fff:0fff::1'])
        assert.equal(publicAddress(addr), false, addr);
    for (const addr of ['2606:4700:4700::1111', '2001:4860:4860::8888', '3fff:1000::1'])
        assert.equal(publicAddress(addr), true, addr);

    const w = await agentWorld(t);
    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === metadataId) return new Response(JSON.stringify(metadata), { headers: { 'content-type': 'APPLICATION/JSON; charset=utf-8' } });
        return origFetch(url, init);
    });
    const flow = await w.start();
    assert.equal(flow.response.status, 303);
});

test('fix 9: device-only clients can register without redirect_uris and with response_types []', async t => {
    const w = await agentWorld(t);
    const ok = await w.post('/register', { client_name: 'CLI Device', grant_types: [DEVICE_GRANT], response_types: [] });
    assert.equal(ok.status, 201, await ok.clone().text());
    const body = await ok.json();
    assert.deepEqual(body.redirect_uris, []);
    assert.deepEqual(body.response_types, []);

    const okOmitted = await w.post('/register', { client_name: 'CLI Device 2', grant_types: [DEVICE_GRANT, 'refresh_token'] });
    assert.equal(okOmitted.status, 201, await okOmitted.clone().text());
    assert.deepEqual((await okOmitted.json()).response_types, []);

    // authorization_code client still requires redirect_uris.
    await error(await w.post('/register', { client_name: 'Bad', grant_types: ['authorization_code', DEVICE_GRANT], redirect_uris: [] }), 'invalid_client_metadata', 400);
});

test('fix 9: client-auth rejects empty kid, non-sig use, future nbf, and prunes JWKS cache to 2000 rows', async t => {
    const w = await agentWorld(t), db = w.env.DB.db, pair = await keyPair();
    assert.throws(() => publicKey({ ...pair.jwk, kid: '' }), { code: 'invalid_client_metadata' });
    assert.throws(() => publicKey({ ...pair.jwk, use: 'enc' }), { code: 'invalid_client_metadata' });
    assert.ok(publicKey({ ...pair.jwk, use: 'sig' }));

    // Future nbf rejected.
    const now = Math.floor(Date.now() / 1000);
    const futureNbf = await assertion(pair, metadataId, { nbf: now + 120 });
    await assert.rejects(
        authenticateAgent(w.env, { client_id: metadataId, token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: [pair.jwk] } },
            { client_assertion_type: ASSERTION, client_assertion: futureNbf }, '/token'),
        { code: 'invalid_client' }
    );

    // JWKS cache pruning to 2000 rows.
    const insert = db.prepare('INSERT INTO agent_metadata_cache(id,metadata,expires_at) VALUES(?,?,?)');
    db.exec('BEGIN');
    for (let i = 0; i < 2005; i++) insert.run(`seed:${i}`, '{}', Date.now() + 1000 + i);
    db.exec('COMMIT');
    const jwksUri = 'https://agent.example/jwks.json';
    const origFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === jwksUri) return new Response(JSON.stringify({ keys: [pair.jwk] }), { headers: { 'content-type': 'application/jwk-set+json' } });
        return origFetch(url, init);
    });
    const validAssertion = await assertion(pair, metadataId);
    assert.equal(await authenticateAgent(w.env, { client_id: metadataId, token_endpoint_auth_method: 'private_key_jwt', jwks_uri: jwksUri },
        { client_assertion_type: ASSERTION, client_assertion: validAssertion }, '/token'), true);
    assert.equal(db.prepare('SELECT count(*) AS n FROM agent_metadata_cache').get().n, 2000);
});

test('fix 9: workspace-join filters to shared apps only and moved email-link decline avoids Browser A redirect_uri', async t => {
    const w = await world(t), db = w.env.DB.db;
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE clients SET workspaces='shared',product='notes',join_workspaces='on',signup_policy='invited',
            initiate_login_uri='https://app.example/start',branding='{"name":"Shared Notes"}' WHERE id='app';
        UPDATE clients SET workspaces='app',product='notes',branding='{"name":"Private App"}' WHERE id='other';`);
    const user = await ensureUser(w.env, 'owner@example.com');
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('ws1','default','team','Team',0)").run();
    db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws1','notes',0)").run();
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws1',?,'owner',0,0)").run(user.id);
    // Add another product 'tasks' so ws1 is joinable for 'app' ('notes' removed from ws1).
    db.exec("UPDATE workspace_products SET product='tasks' WHERE workspace_id='ws1'; UPDATE clients SET product='tasks' WHERE id='other'");
    const { cookies } = await issueSession(w.env, user, 'email');
    const cookie = cookies.map(c => c.split(';')[0]).join('; ');
    // Start join offer via /authorize with existing session.
    const authRes = await w.authorize({}, cookie);
    assert.equal(authRes.status, 303);
    const joinUrl = new URL(authRes.headers.get('location'));
    assert.equal(joinUrl.pathname, '/workspace-join');
    const reqId = joinUrl.searchParams.get('request_id');
    const jar = cookie + '; ' + cookieJar(authRes);

    // GET /workspace-join must NOT display Private App (workspaces='app').
    const joinPage = await (await w.call(joinUrl.pathname + joinUrl.search, { headers: { cookie: jar } })).text();
    assert.ok(!joinPage.includes('Private App'));

    // Mark request as moved from another browser (email_link_move_id != null) and decline -> redirects to appStartUrl with iss, NOT redirect_uri?state=...
    db.prepare("UPDATE auth_requests SET email_link_move_id='moved-1' WHERE id=?").run(reqId);
    const declined = await w.call('/workspace-join', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie: jar },
        body: new URLSearchParams({ request_id: reqId, csrf: csrf(jar), action: 'decline' })
    });
    assert.equal(declined.status, 303);
    assert.equal(declined.headers.get('location'), 'https://app.example/start?iss=https%3A%2F%2Fid.example.com');
});
