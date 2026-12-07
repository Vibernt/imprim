// Wave 2 formal hardening suite:
// 1. Exhaustive typestate transition-table & monotonicity verification (lifecycle.mjs).
// 2. Targeted regression tests for concurrent DPoP downgrade/jkt-swap, concurrent agent-code replay,
//    workspace-ended device poll revocation, and stillLive() (/introspect + RFC 8693) enforcement.
// 3. 5,000-step deterministic seeded Alloy-style invariant model oracle across all 5 state machines.
// 4. Deterministic seeded end-to-end simulation interleaving real Imprim D1 server + imprim-worker 0.2.0
//    MCP/backchannel middleware across realms, workspaces, DPoP keys, clock skew, demotions, and revocations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, basic } from './support/world.mjs';
import { agentWorld, resource, metadataId, error } from './support/agents.mjs';
import { dpopKey } from './support/machine-keys.mjs';
import { createClient } from '../packages/imprim-client/index.mjs';
import { createMemoryStorage, createWorkerAuth } from '../packages/imprim-worker/index.mjs';
import {
    AUTH_CODE_STATES,
    AUTH_CODE_TRANSITIONS,
    DEVICE_STATES,
    DEVICE_TRANSITIONS,
    DPOP_STATES,
    DPOP_TRANSITIONS,
    GRANT_STATES,
    GRANT_TRANSITIONS,
    REFRESH_TOKEN_STATES,
    REFRESH_TOKEN_TRANSITIONS,
    assertAttenuatedScopes,
    assertAuthCodeTransition,
    assertDeviceTransition,
    assertDpopTransition,
    assertGrantTransition,
    assertRefreshTransition,
    canTransition,
    deviceState,
    grantState,
    refreshTokenState
} from '../apps/server/src/agents/lifecycle.mjs';
import { liveGrantGuard } from '../apps/server/src/agents/guards.mjs';
import { agentToken } from '../apps/server/src/agents/token.mjs';
import { deliverRevocation } from '../apps/server/src/agents/revocation.mjs';
import { signAgentJwt } from '../apps/server/src/agents/grants.mjs';
import { realmEnv } from '../apps/server/src/realms/realm.mjs';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

// Deterministic PRNG (mulberry32) so every simulation run is 100% reproducible by seed.
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const decodeJwt = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

// --- 1. Exhaustive Typestate Transition-Table Verification ---

test('typestate transition tables enforce exact allowed/forbidden edges and absorbing terminal states', () => {
    const specs = [
        { name: 'AUTH_CODE', states: AUTH_CODE_STATES, table: AUTH_CODE_TRANSITIONS, assertFn: assertAuthCodeTransition, terminal: ['expired', 'replayed'] },
        { name: 'DEVICE', states: DEVICE_STATES, table: DEVICE_TRANSITIONS, assertFn: assertDeviceTransition, terminal: ['denied', 'consumed', 'expired'] },
        { name: 'GRANT', states: GRANT_STATES, table: GRANT_TRANSITIONS, assertFn: assertGrantTransition, terminal: ['revoked', 'expired'] },
        { name: 'REFRESH', states: REFRESH_TOKEN_STATES, table: REFRESH_TOKEN_TRANSITIONS, assertFn: assertRefreshTransition, terminal: ['reused'] },
        { name: 'DPOP', states: DPOP_STATES, table: DPOP_TRANSITIONS, assertFn: null, terminal: [] }
    ];

    for (const { name, states, table, assertFn, terminal } of specs) {
        assert.equal(Object.isFrozen(table), true, `${name} table must be frozen`);
        assert.deepEqual(Object.keys(table).sort(), [...states].sort(), `${name} states match table keys`);
        for (const from of states) {
            assert.equal(Object.isFrozen(table[from]), true, `${name}.${from} must be frozen`);
            if (terminal.includes(from)) assert.deepEqual(table[from], [], `${name}.${from} must be absorbing`);
            for (const to of states) {
                const allowed = table[from].includes(to);
                assert.equal(canTransition(table, from, to), allowed, `${name}: ${from} -> ${to}`);
                if (assertFn) {
                    if (allowed) assert.equal(assertFn(from, to), to);
                    else assert.throws(() => assertFn(from, to), err => err.code === 'invalid_grant');
                }
            }
            assert.equal(canTransition(table, from, 'unknown_state'), false);
        }
    }

    // DPoP monotonicity: never downgrade bound->unbound, never switch jkt, never allow unbound under required.
    assert.equal(assertDpopTransition('optional', null, null), null);
    assert.equal(assertDpopTransition('optional', null, 'jkt-A'), 'jkt-A');
    assert.equal(assertDpopTransition('optional', 'jkt-A', 'jkt-A'), 'jkt-A');
    assert.equal(assertDpopTransition('required', null, 'jkt-A'), 'jkt-A');
    assert.throws(() => assertDpopTransition('required', null, null), { code: 'invalid_dpop_proof' });
    assert.throws(() => assertDpopTransition('optional', 'jkt-A', null), { code: 'invalid_dpop_proof' });
    assert.throws(() => assertDpopTransition('optional', 'jkt-A', 'jkt-B'), { code: 'invalid_dpop_proof' });

    // Scope attenuation lattice: strict non-empty duplicate-free subset + catalogue containment.
    const cat = { read: 'Read', write: 'Write', admin: 'Admin' };
    assert.equal(assertAttenuatedScopes('read write', undefined, { catalogue: cat }), 'read write');
    assert.equal(assertAttenuatedScopes('read write', 'read', { catalogue: cat }), 'read');
    assert.throws(() => assertAttenuatedScopes('read', 'read write', { catalogue: cat }), { code: 'invalid_scope' });
    assert.throws(() => assertAttenuatedScopes('read write', 'admin', { catalogue: cat }), { code: 'invalid_scope' });
    assert.throws(() => assertAttenuatedScopes('read write', '', { catalogue: cat }), { code: 'invalid_scope' });
    assert.throws(() => assertAttenuatedScopes('read write', 'read read', { catalogue: cat }), { code: 'invalid_scope' });
    assert.throws(() => assertAttenuatedScopes('read write', 'write', { catalogue: { read: 'Read' } }), { code: 'invalid_scope' });
});

// --- 2. Targeted Regression Tests for Fixed Wave 2 Concurrency & Enforcement Bugs ---

test('regression 1: liveGrantGuard atomically blocks concurrent DPoP downgrade (Bearer) and jkt swap', async t => {
    const w = await agentWorld(t), keyA = await dpopKey(), keyB = await dpopKey();
    const { tokens } = await w.grant();
    const grantId = decodeJwt(tokens.access_token).grant_id;
    const now = Date.now();
    const grant = w.env.DB.db.prepare('SELECT * FROM agent_grants WHERE id=?').get(grantId);
    const app = w.env.DB.db.prepare("SELECT * FROM clients WHERE id='app'").get();

    // Grant starts unbound: both Bearer (bound=null) and DPoP keyA pass liveGrantGuard.
    assert.equal(grant.dpop_jkt, null);
    const check = bound => {
        const g = liveGrantGuard(grant, app, now, bound);
        return w.env.DB.db.prepare(`SELECT (${g.sql}) AS ok`).get(...g.args).ok;
    };
    assert.equal(check(null), 1);
    assert.equal(check(keyA.jkt), 1);

    // Simulate concurrent request binding the grant to keyA AFTER a racing request already read grant.dpop_jkt === null.
    w.env.DB.db.prepare('UPDATE agent_grants SET dpop_jkt=? WHERE id=?').run(keyA.jkt, grantId);

    // Even with the stale `grant` snapshot (grant.dpop_jkt === null), liveGrantGuard atomically blocks Bearer AND keyB!
    assert.equal(check(null), 0, 'concurrent Bearer downgrade must be blocked atomically in SQL');
    assert.equal(check(keyB.jkt), 0, 'concurrent jkt swap must be blocked atomically in SQL');
    assert.equal(check(keyA.jkt), 1, 'same keyA remains allowed');

    // End-to-end: refreshing with keyA binds the grant; racing Bearer or keyB refresh fails closed.
    const r1 = await w.form('/token', { grant_type: 'refresh_token', client_id: metadataId, resource, refresh_token: tokens.refresh_token }, '', { dpop: await keyA.proof() });
    assert.equal(r1.status, 200);
    const { refresh_token: rt2 } = await r1.json();
    await error(await w.refresh(rt2), 'invalid_dpop_proof');
    await error(await w.form('/token', { grant_type: 'refresh_token', client_id: metadataId, resource, refresh_token: rt2 }, '', { dpop: await keyB.proof() }), 'invalid_dpop_proof');
});

test('regression 2: concurrent agent authorization_code replay race revokes the grant (RFC 9700 §4.2.4)', async t => {
    const w = await agentWorld(t);
    const flow = await w.start();
    const approved = await w.approve(flow);
    const code = new URL(approved.headers.get('location')).searchParams.get('code');

    // Intercept the agent_codes SELECT so both concurrent requests observe the code before either executes its D1 batch.
    let waiters = 0, release;
    const barrier = new Promise(resolve => { release = resolve; });
    const origPrepare = w.env.DB.prepare;
    w.env.DB.prepare = sql => {
        const stmt = origPrepare(sql);
        if (sql.startsWith('SELECT * FROM agent_codes WHERE hash=?')) {
            return {
                bind: (...args) => {
                    const bound = stmt.bind(...args);
                    return {
                        ...bound,
                        first: async () => {
                            const row = await bound.first();
                            if (++waiters === 2) release();
                            await barrier;
                            return row;
                        }
                    };
                }
            };
        }
        return stmt;
    };

    const body = { grant_type: 'authorization_code', client_id: metadataId, resource, code, redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier };
    const req = () => new Request(`${w.env.ISSUER}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const settled = await Promise.allSettled([
        agentToken(req(), w.env, body, { waitUntil() {} }),
        agentToken(req(), w.env, body, { waitUntil() {} })
    ]);
    w.env.DB.prepare = origPrepare;

    const fulfilled = settled.filter(s => s.status === 'fulfilled');
    const rejected = settled.filter(s => s.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'exactly one concurrent code exchange may succeed');
    assert.equal(rejected.length, 1, 'the racing replay must fail');
    assert.equal(rejected[0].reason.code, 'invalid_grant');

    // Critical invariant: the racing loser MUST have revoked the grant created by the winner!
    const grant = w.env.DB.db.prepare('SELECT id, revoked_at FROM agent_grants').get();
    assert.ok(grant.revoked_at !== null, 'concurrent code replay must revoke the grant');
    assert.equal(w.env.DB.db.prepare("SELECT count(*) n FROM audit WHERE event='agent_code_replay'").get().n, 1);
    assert.equal(w.env.DB.db.prepare("SELECT count(*) n FROM agent_revocation_outbox WHERE reason='agent_code_replay'").get().n, 1);

    // Winner's refresh token must immediately fail.
    const winnerTokens = await fulfilled[0].value.json();
    await error(await w.refresh(winnerTokens.refresh_token), 'invalid_grant');
});

test('regression 3: pollDevice revokes and queues backchannel when workspace access ends between approval and poll', async t => {
    const w = await agentWorld(t);
    const db = w.env.DB.db;
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE clients SET workspaces='shared', product='notes', agent_resource_prefixes='["https://app.example/mcp"]',
        agent_workspace_resources='["https://app.example/mcp"]' WHERE id='app'`);
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,status,personal_owner,created) VALUES('ws1','default','team','Team','active',NULL,0)").run();
    db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws1','notes',0)").run();
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws1',?,'owner',0,0)").run(w.user.id);

    const mcpRes = 'https://app.example/mcp';
    const dev = await (await w.form('/device_authorization', { client_id: metadataId, resource: mcpRes, scope: 'read' })).json();
    const devicePage = await w.call(`/device?user_code=${dev.user_code}`, { headers: { cookie: w.cookie } });
    const reqId = new URL(devicePage.headers.get('location')).searchParams.get('request_id');
    const consentCookie = [w.cookie, devicePage.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')].join('; ');
    const approved = await w.form('/agent/consent', { request_id: reqId, csrf: w.csrf, decision: 'approve', workspace_id: 'ws1', scope: 'read' }, consentCookie);
    assert.equal(approved.status, 200);

    // Remove user from ws1 BEFORE the device polls /token.
    db.prepare("DELETE FROM workspace_members WHERE workspace_id='ws1' AND user_id=?").run(w.user.id);
    db.exec('UPDATE agent_devices SET next_poll=0');

    await error(await w.form('/token', { client_id: metadataId, resource: mcpRes, grant_type: DEVICE_GRANT, device_code: dev.device_code }), 'invalid_grant');
    const grant = db.prepare('SELECT revoked_at FROM agent_grants').get();
    assert.ok(grant.revoked_at !== null, 'ended workspace device grant must be revoked on poll');
    assert.equal(db.prepare("SELECT count(*) n FROM agent_revocation_outbox WHERE reason='workspace_access_ended'").get().n, 1);
});

test('regression 4: stillLive (/introspect & RFC 8693) enforces DPoP binding, max_grant_days, agent_access, catalogue, and admission', async t => {
    const w = await agentWorld(t), db = w.env.DB.db, keyA = await dpopKey();
    const OTHER = 'https://other.example/w/team-one/mcp';
    db.exec(`UPDATE clients SET agent_access='on', agent_resource_prefixes='["https://other.example/w/"]',
        agent_scope_catalogue='{"read":"Read"}', token_exchange_from='{"app":["read"]}' WHERE id='other'`);

    const { tokens } = await w.grant();
    const ask = token => w.form('/introspect', { token }, '', { authorization: basic() }).then(r => r.json());
    const tryExchange = () => w.form('/token', {
        grant_type: EXCHANGE_GRANT, subject_token: tokens.access_token,
        subject_token_type: ACCESS_TOKEN_TYPE, resource: OTHER
    }, '', { authorization: basic() });

    assert.equal((await ask(tokens.access_token)).active, true);

    // 1. Grant becomes DPoP-bound -> earlier unbound Bearer token MUST immediately become inactive and non-exchangeable!
    const boundRes = await w.form('/token', { grant_type: 'refresh_token', client_id: metadataId, resource, refresh_token: tokens.refresh_token }, '', { dpop: await keyA.proof() });
    assert.equal(boundRes.status, 200);
    const boundTokens = await boundRes.json();
    assert.equal((await ask(tokens.access_token)).active, false, 'pre-binding Bearer token must be inactive once grant is DPoP-bound');
    await error(await tryExchange(), 'invalid_grant');
    assert.equal((await ask(boundTokens.access_token)).active, true, 'matching DPoP-bound token remains active');

    // 2. Shortening agent_max_grant_days below grant age deactivates introspection.
    db.prepare('UPDATE agent_grants SET created=?').run(Date.now() - 10 * 86400000);
    db.exec("UPDATE clients SET agent_max_grant_days=5 WHERE id='app'");
    assert.equal((await ask(boundTokens.access_token)).active, false);
    db.exec("UPDATE clients SET agent_max_grant_days=90 WHERE id='app'");
    assert.equal((await ask(boundTokens.access_token)).active, true);

    // 3. Disabling agent_access deactivates introspection.
    db.exec("UPDATE clients SET agent_access='off' WHERE id='app'");
    assert.equal((await ask(boundTokens.access_token)).active, false);
    db.exec("UPDATE clients SET agent_access='on' WHERE id='app'");

    // 4. Removing scope from catalogue deactivates introspection.
    db.exec(`UPDATE clients SET agent_scope_catalogue='{"write":"Write"}' WHERE id='app'`);
    assert.equal((await ask(boundTokens.access_token)).active, false);
    db.exec(`UPDATE clients SET agent_scope_catalogue='{"read":"Read","write":"Write"}' WHERE id='app'`);
    assert.equal((await ask(boundTokens.access_token)).active, true);

    // 5. Promoting user to platform admin bars app admission -> introspection immediately returns inactive.
    db.prepare("INSERT OR REPLACE INTO admins(realm_id,email,role,created,created_by) VALUES('default',?,'platform',0,'test')").run(w.user.email);
    assert.equal((await ask(boundTokens.access_token)).active, false);
});

// --- 3. 5,000-Step Deterministic Seeded Alloy-Style Invariant Model Oracle ---

test('5,000-step deterministic seeded Alloy-style state-machine oracle across all 5 typestate models', () => {
    const SEEDS = [0xC0DE0001, 0xC0DE0002, 0xC0DE0003, 0xC0DE0004, 0xC0DE0005];
    let totalSteps = 0;

    for (const seed of SEEDS) {
        const rng = mulberry32(seed);
        let now = 1_750_000_000_000;
        const catalogue = { read: 'Read', write: 'Write', deploy: 'Deploy' };
        const allScopes = Object.keys(catalogue);

        // Model entities
        let code = { state: 'issued', expiresAt: now + 60_000 };
        let device = { status: 'pending', expires_at: now + 600_000, grantId: null };
        let grant = { created: now, expires_at: now + 7 * 86400000, revoked_at: null, dpop_jkt: null, scope: 'read write' };
        let policy = { agent_dpop: rng() < 0.3 ? 'required' : 'optional', maxGrantDays: 7 };
        let refreshChain = [{ id: 0, spent_at: null, replacement_hash: null, grace_spent: 0 }];
        let nextRefreshId = 1;

        for (let step = 0; step < 1000; step++) {
            totalSteps++;
            const op = Math.floor(rng() * 8);

            if (op === 0) {
                // Advance clock (small jitter or large jump)
                now += rng() < 0.85 ? Math.floor(rng() * 8_000) : Math.floor(rng() * 120_000);
            } else if (op === 1) {
                // Auth code transition check
                const prev = code.state === 'issued' && now >= code.expiresAt ? 'expired' : code.state;
                code.state = prev;
                const want = pick(rng, AUTH_CODE_STATES);
                if (canTransition(AUTH_CODE_TRANSITIONS, prev, want)) {
                    assert.equal(assertAuthCodeTransition(prev, want), want);
                    code.state = want;
                    if (want === 'replayed' && grant.revoked_at === null) grant.revoked_at = now;
                } else {
                    assert.throws(() => assertAuthCodeTransition(prev, want), { code: 'invalid_grant' });
                }
                // Invariant: replayed code NEVER leaves grant active.
                if (code.state === 'replayed') assert.notEqual(grantState(grant, now, policy.maxGrantDays), 'active');
            } else if (op === 2) {
                // Device transition check
                const prev = deviceState(device, now);
                const want = pick(rng, DEVICE_STATES);
                if (canTransition(DEVICE_TRANSITIONS, prev, want)) {
                    assert.equal(assertDeviceTransition(prev, want), want);
                    if (want === 'approved' || want === 'denied' || want === 'consumed') device.status = want;
                    if (want === 'expired') device.expires_at = now;
                } else {
                    assert.throws(() => assertDeviceTransition(prev, want), { code: 'invalid_grant' });
                }
                // Invariant: terminal device states never return to pending/approved.
                if (['denied', 'consumed', 'expired'].includes(prev)) {
                    assert.equal(canTransition(DEVICE_TRANSITIONS, prev, 'pending'), false);
                    assert.equal(canTransition(DEVICE_TRANSITIONS, prev, 'approved'), false);
                }
            } else if (op === 3) {
                // DPoP monotonicity transition check
                const presented = pick(rng, [null, 'jkt-1', 'jkt-2']);
                const prevJkt = grant.dpop_jkt;
                const shouldPass = (policy.agent_dpop !== 'required' || presented !== null) && (!prevJkt || prevJkt === presented);
                if (shouldPass) {
                    const out = assertDpopTransition(policy.agent_dpop, prevJkt, presented);
                    assert.equal(out, presented);
                    if (out && !grant.dpop_jkt) grant.dpop_jkt = out;
                } else {
                    assert.throws(() => assertDpopTransition(policy.agent_dpop, prevJkt, presented), { code: 'invalid_dpop_proof' });
                    assert.equal(grant.dpop_jkt, prevJkt, 'failed DPoP check must never mutate binding');
                }
                // Invariant: once bound, dpop_jkt never becomes null or switches keys.
                if (prevJkt !== null) assert.equal(grant.dpop_jkt, prevJkt);
            } else if (op === 4) {
                // Refresh token rotation / grace / replay check
                const tok = pick(rng, refreshChain);
                const succ = tok.replacement_hash ? refreshChain.find(x => x.id === tok.replacement_hash) : null;
                const st = refreshTokenState(tok, { now, graceMs: 10_000, successorLive: Boolean(succ && succ.spent_at === null) });
                const gState = grantState(grant, now, policy.maxGrantDays);

                if (st === 'spent_final') {
                    assert.equal(assertRefreshTransition(st, 'reused'), 'reused');
                    grant.revoked_at ??= now;
                } else if (gState === 'active') {
                    if (st === 'live') {
                        assert.equal(assertRefreshTransition(st, 'spent_grace'), 'spent_grace');
                        const next = { id: nextRefreshId++, spent_at: null, replacement_hash: null, grace_spent: 0 };
                        tok.spent_at = now;
                        tok.replacement_hash = next.id;
                        refreshChain.push(next);
                    } else if (st === 'spent_grace') {
                        assert.equal(assertRefreshTransition(st, 'spent_final'), 'spent_final');
                        const next = { id: nextRefreshId++, spent_at: null, replacement_hash: null, grace_spent: 0 };
                        succ.spent_at = now;
                        succ.replacement_hash = next.id;
                        succ.grace_spent = 1;
                        refreshChain.push(next);
                    }
                } else {
                    // Revoked or expired grant MUST NEVER transition back to active.
                    assert.throws(() => assertGrantTransition(gState, 'active'), { code: 'invalid_grant' });
                }
            } else if (op === 5) {
                // Scope attenuation check (random subset + escalation attempt)
                const candidate = allScopes.filter(() => rng() < 0.6);
                const requested = candidate.join(' ');
                const grantSet = new Set(grant.scope.split(' '));
                const valid = candidate.length > 0 && candidate.every(s => grantSet.has(s) && Object.hasOwn(catalogue, s));
                if (valid) {
                    const out = assertAttenuatedScopes(grant.scope, requested, { catalogue });
                    for (const s of out.split(' ')) assert.ok(grantSet.has(s), 'zero scope escalation');
                } else {
                    assert.throws(() => assertAttenuatedScopes(grant.scope, requested, { catalogue }), { code: 'invalid_scope' });
                }
            } else if (op === 6) {
                // Random grant revocation
                if (grantState(grant, now, policy.maxGrantDays) === 'active' && rng() < 0.05) {
                    assert.equal(assertGrantTransition('active', 'revoked'), 'revoked');
                    grant.revoked_at = now;
                }
            } else {
                // Verify global monotonic invariants every cycle
                const liveTokens = refreshChain.filter(x => x.spent_at === null);
                assert.ok(liveTokens.length <= 1, 'at most one live unspent refresh token in the family');
                if (grant.revoked_at !== null) {
                    assert.equal(grantState(grant, now, policy.maxGrantDays), 'revoked');
                }
            }
        }
    }
    assert.equal(totalSteps, 5000);
});

// --- 4. Deterministic Seeded End-to-End Simulation (Real Imprim Server + imprim-worker 0.2.0 RP) ---

test('deterministic seeded simulation: 600 randomized auth/delegation/DPoP/workspace/revocation interleavings across 3 seeds against real server + imprim-worker RP', async t => {
    const w = await agentWorld(t);
    const db = w.env.DB.db;
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);

    // Configure shared workspaces + 3-scope catalogue + workspace-choice MCP resource on default realm.
    const MCP_RESOURCE = 'https://app.example/mcp';
    const ROLE_SCOPES = {
        owner: ['read', 'write', 'admin'],
        member: ['read', 'write'],
        viewer: ['read']
    };
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE clients SET workspaces='shared', product='app', backchannel_uri='https://app.example/backchannel',
        agent_access='on',
        agent_registration_methods='["metadata_document","dynamic"]',
        agent_scope_catalogue='{"read":"Read","write":"Write","admin":"Admin"}',
        agent_resource_prefixes='["https://app.example/w/","https://app.example/mcp"]',
        agent_workspace_resources='["https://app.example/mcp"]' WHERE id='app'`);

    // Create two workspaces (ws-alpha, ws-beta) in default realm.
    for (const [wsId, name] of [['ws-alpha', 'Alpha'], ['ws-beta', 'Beta']]) {
        db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,status,personal_owner,created) VALUES(?,'default','team',?,'active',NULL,?)").run(wsId, name, clock);
        db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES(?,'app',?)").run(wsId, clock);
        db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES(?,?,'owner',?,?)").run(wsId, w.user.id, clock, clock);
    }

    // Create a second isolated realm ('tenant-b') with its own signing key to verify zero cross-realm token bleed.
    const REALM_B_ISSUER = 'https://id.tenant-b.example';
    db.prepare("INSERT INTO realms(id,issuer,display_name,config,created) VALUES('tenant-b',?,'Tenant B','{}',?)").run(REALM_B_ISSUER, clock);
    const realmBRow = db.prepare("SELECT * FROM realms WHERE id='tenant-b'").get();
    const realmBEnv = realmEnv(w.env, realmBRow);
    const foreignToken = await signAgentJwt(realmBEnv, {
        iss: REALM_B_ISSUER, aud: MCP_RESOURCE, sub: w.user.id, client_id: metadataId,
        grant_id: 'foreign-grant-1', workspace_id: 'ws-alpha', scope: 'read write admin',
        jti: 'foreign-jti-1', iat: Math.floor(clock / 1000), exp: Math.floor(clock / 1000) + 60
    });

    // Wire real imprim-worker 0.2.0 RP middleware + memory storage for ws-alpha and ws-beta.
    const rpStorage = createMemoryStorage();
    const roleState = { 'ws-alpha': 'owner', 'ws-beta': 'owner' };
    const syncWorkspaceToRp = async (wsId, version, { status = 'active', role = roleState[wsId] } = {}) => {
        await rpStorage.saveWorkspaceSnapshot({
            workspaceId: wsId, name: wsId, kind: 'team', status, products: ['app'], version,
            closedAt: status === 'closed' ? clock : null,
            members: role ? [{ sub: w.user.id, email: w.user.email, role }] : [],
            syncedAt: clock
        });
    };
    let wsVersion = 1;
    await syncWorkspaceToRp('ws-alpha', wsVersion);
    await syncWorkspaceToRp('ws-beta', wsVersion);

    const rpClient = createClient({
        issuer: w.env.ISSUER,
        clientId: 'app',
        clientSecret: 'secret',
        fetch: (url, init) => w.call(new URL(url).pathname + new URL(url).search, init)
    });
    const rpAuth = createWorkerAuth({
        client: rpClient,
        issuer: w.env.ISSUER,
        origin: 'https://app.example',
        storage: rpStorage,
        now: () => clock,
        mcp: {
            roleScopes: ROLE_SCOPES,
            resolveResource: req => {
                const wsId = new URL(req.url).searchParams.get('ws') || 'ws-alpha';
                return {
                    resource: MCP_RESOURCE,
                    resourceMetadataUrl: 'https://app.example/.well-known/oauth-protected-resource/mcp',
                    workspaceId: wsId,
                    scopes: ['read', 'write', 'admin']
                };
            }
        }
    });

    // INVARIANT 5 (cross-realm): token signed by tenant-b MUST NEVER be accepted by default realm /introspect or RP!
    const foreignIntro = await (await w.form('/introspect', { token: foreignToken }, '', { authorization: basic() })).json();
    assert.equal(foreignIntro.active, false, 'cross-realm token must introspect active:false');
    await assert.rejects(
        rpAuth.authenticateMcp(new Request(`${MCP_RESOURCE}?ws=ws-alpha`, { method: 'POST', headers: { authorization: `Bearer ${foreignToken}` } })),
        err => err.status === 401 && err.code === 'invalid_token'
    );

    // Helper: deliver all undelivered agent_revocation_outbox rows straight into rpAuth.handleBackchannel().
    const origFetch = globalThis.fetch;
    const drainRevocationsToRp = async () => {
        const pending = db.prepare("SELECT id FROM agent_revocation_outbox WHERE delivered_at IS NULL AND delivery_state='pending'").all();
        for (const row of pending) {
            const restore = globalThis.fetch;
            globalThis.fetch = async (url, init) => {
                if (String(url) === 'https://app.example/backchannel') {
                    return rpAuth.handleBackchannel(new Request(url, init));
                }
                return origFetch(url, init);
            };
            try { await deliverRevocation(w.env, { body: { event_id: row.id } }); }
            finally { globalThis.fetch = restore; }
        }
    };

    const keyA = await dpopKey(), keyB = await dpopKey();
    const SEEDS = [0x20261207, 0x20261208, 0x20261209];

    // Helper: create a live workspace-scoped grant via real OAuth PKCE or RFC 8628 device flow.
    const issueGrant = async ({ wsId, scopes, useDevice, bindKey }) => {
        const scopeStr = scopes.join(' ');
        if (useDevice) {
            const dev = await (await w.form('/device_authorization', { client_id: metadataId, resource: MCP_RESOURCE, scope: scopeStr })).json();
            const dp = await w.call(`/device?user_code=${dev.user_code}`, { headers: { cookie: w.cookie } });
            const reqId = new URL(dp.headers.get('location')).searchParams.get('request_id');
            const ck = [w.cookie, dp.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')].join('; ');
            const params = new URLSearchParams({ request_id: reqId, csrf: w.csrf, decision: 'approve', workspace_id: wsId });
            for (const s of scopes) params.append('scope', s);
            const appRes = await w.call('/agent/consent', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie: ck }, body: params });
            assert.equal(appRes.status, 200);
            db.exec('UPDATE agent_devices SET next_poll=0');
            const headers = bindKey ? { dpop: await bindKey.proof({ htu: `${w.env.ISSUER}/token`, iat: Math.floor(clock / 1000) }) } : {};
            const tokRes = await w.form('/token', { client_id: metadataId, resource: MCP_RESOURCE, grant_type: DEVICE_GRANT, device_code: dev.device_code }, '', headers);
            assert.equal(tokRes.status, 200, await tokRes.clone().text());
            return { tokens: await tokRes.json(), deviceCode: dev.device_code };
        }
        const flow = await w.start({ resource: MCP_RESOURCE, scope: scopeStr });
        const params = new URLSearchParams({ request_id: flow.id, csrf: w.csrf, decision: 'approve', workspace_id: wsId });
        for (const s of scopes) params.append('scope', s);
        const appRes = await w.call('/agent/consent', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie: flow.cookie }, body: params });
        assert.equal(appRes.status, 303);
        const code = new URL(appRes.headers.get('location')).searchParams.get('code');
        const headers = bindKey ? { dpop: await bindKey.proof({ htu: `${w.env.ISSUER}/token`, iat: Math.floor(clock / 1000) }) } : {};
        const tokRes = await w.form('/token', {
            grant_type: 'authorization_code', client_id: metadataId, resource: MCP_RESOURCE, code,
            redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier
        }, '', headers);
        assert.equal(tokRes.status, 200, await tokRes.clone().text());
        return { tokens: await tokRes.json(), code };
    };

    // Helper: call imprim-worker RP authenticateMcp with Bearer or DPoP proof.
    const callRp = async (accessToken, { wsId, dpopKey: key = null, requiredScopes = [], customProof = null } = {}) => {
        const url = `${MCP_RESOURCE}?ws=${wsId}`;
        const headers = {};
        if (key || customProof) {
            headers.authorization = `DPoP ${accessToken}`;
            headers.dpop = customProof ?? await key.proof({ htm: 'POST', htu: MCP_RESOURCE, accessToken, iat: Math.floor(clock / 1000) });
        } else {
            headers.authorization = `Bearer ${accessToken}`;
        }
        return rpAuth.authenticateMcp(new Request(url, { method: 'POST', headers }), { requiredScopes });
    };

    // Track simulated grants and enforce all 5 security invariants across 3 seeds × 200 randomized actions = 600 steps!
    const grants = [];
    let opsExecuted = 0;

    // Seed initial grants across both workspaces (one Bearer, one DPoP-bound, one Device).
    for (const cfg of [
        { wsId: 'ws-alpha', scopes: ['read', 'write', 'admin'], useDevice: false, bindKey: null },
        { wsId: 'ws-alpha', scopes: ['read', 'write'], useDevice: false, bindKey: keyA },
        { wsId: 'ws-beta', scopes: ['read', 'write'], useDevice: true, bindKey: null }
    ]) {
        const { tokens, code, deviceCode } = await issueGrant(cfg);
        const claims = decodeJwt(tokens.access_token);
        grants.push({
            id: claims.grant_id,
            wsId: cfg.wsId,
            approvedScopes: new Set(cfg.scopes),
            dpopKey: cfg.bindKey,
            latestRefresh: tokens.refresh_token,
            spentRefreshes: [],
            tokens: [{ jwt: tokens.access_token, exp: claims.exp, scopes: claims.scope.split(' '), dpopKey: cfg.bindKey }],
            revoked: false,
            code,
            deviceCode
        });
    }

    for (const seed of SEEDS) {
        const rng = mulberry32(seed);
        for (let step = 0; step < 200; step++) {
            opsExecuted++;
            // Keep session alive across multi-seed virtual clock advances.
            db.prepare('UPDATE sessions SET expires_at=?').run(clock + 86400000);
            const action = Math.floor(rng() * 10);
            const g = pick(rng, grants);

            if (action === 0) {
                clock += 2000 + Math.floor(rng() * 6000);
            } else if (action === 1) {
                const escalate = rng() < 0.25;
                const held = [...g.approvedScopes];
                const scopeReq = escalate ? [...held, 'super_root'].join(' ') : pick(rng, [undefined, held[0], held.join(' ')]);
                const prevRefresh = g.latestRefresh;
                const headers = g.dpopKey ? { dpop: await g.dpopKey.proof({ htu: `${w.env.ISSUER}/token`, iat: Math.floor(clock / 1000) }) } : {};
                const res = await w.form('/token', {
                    grant_type: 'refresh_token', client_id: metadataId, resource: MCP_RESOURCE,
                    refresh_token: prevRefresh, ...(scopeReq !== undefined ? { scope: scopeReq } : {})
                }, '', headers);

                if (g.revoked || !roleState[g.wsId]) {
                    assert.equal(res.status, 400, 'INVARIANT 1: revoked/unmembered grant must never refresh');
                    g.revoked = true;
                } else if (escalate) {
                    assert.equal(res.status, 400, 'INVARIANT 2: scope escalation on refresh must be rejected');
                    assert.equal((await res.json()).error, 'invalid_scope');
                } else {
                    assert.equal(res.status, 200, await res.clone().text());
                    const next = await res.json();
                    const c = decodeJwt(next.access_token);
                    for (const s of c.scope.split(' ')) assert.ok(g.approvedScopes.has(s), `scope ${s} escalated`);
                    if (g.dpopKey) assert.equal(c.cnf?.jkt, g.dpopKey.jkt);
                    assert.equal(c.workspace_id, g.wsId);
                    g.spentRefreshes.push({ token: prevRefresh, spentAt: clock });
                    g.latestRefresh = next.refresh_token;
                    g.tokens.push({ jwt: next.access_token, exp: c.exp, scopes: c.scope.split(' '), dpopKey: g.dpopKey });
                }
            } else if (action === 2) {
                if (g.dpopKey) {
                    const bearerRes = await w.form('/token', { grant_type: 'refresh_token', client_id: metadataId, resource: MCP_RESOURCE, refresh_token: g.latestRefresh });
                    assert.equal(bearerRes.status, 400, 'INVARIANT 4: Bearer downgrade on DPoP grant must fail');
                    const otherKey = g.dpopKey === keyA ? keyB : keyA;
                    const swapRes = await w.form('/token', { grant_type: 'refresh_token', client_id: metadataId, resource: MCP_RESOURCE, refresh_token: g.latestRefresh }, '', {
                        dpop: await otherKey.proof({ htu: `${w.env.ISSUER}/token`, iat: Math.floor(clock / 1000) })
                    });
                    assert.equal(swapRes.status, 400, 'INVARIANT 4: jkt swap on DPoP grant must fail');
                }
            } else if (action === 3) {
                const old = g.spentRefreshes.find(r => clock - r.spentAt > 11_000);
                if (old) {
                    const headers = g.dpopKey ? { dpop: await g.dpopKey.proof({ htu: `${w.env.ISSUER}/token`, iat: Math.floor(clock / 1000) }) } : {};
                    const res = await w.form('/token', { grant_type: 'refresh_token', client_id: metadataId, resource: MCP_RESOURCE, refresh_token: old.token }, '', headers);
                    assert.equal(res.status, 400, 'INVARIANT 3: replayed refresh token must fail');
                    g.revoked = true;
                    const row = db.prepare('SELECT revoked_at FROM agent_grants WHERE id=?').get(g.id);
                    assert.ok(row.revoked_at !== null, 'INVARIANT 3: refresh replay must revoke entire grant');
                    await drainRevocationsToRp();
                }
            } else if (action === 4) {
                if (g.code && !g.revoked) {
                    const res = await w.form('/token', {
                        grant_type: 'authorization_code', client_id: metadataId, resource: MCP_RESOURCE, code: g.code,
                        redirect_uri: 'http://127.0.0.1:4567/callback', code_verifier: w.verifier
                    });
                    assert.equal(res.status, 400);
                    g.revoked = true;
                    assert.ok(db.prepare('SELECT revoked_at FROM agent_grants WHERE id=?').get(g.id).revoked_at !== null);
                    await drainRevocationsToRp();
                } else if (g.deviceCode) {
                    const res = await w.form('/token', { client_id: metadataId, resource: MCP_RESOURCE, grant_type: DEVICE_GRANT, device_code: g.deviceCode });
                    assert.equal(res.status, 400);
                }
            } else if (action === 5) {
                const targetWs = pick(rng, ['ws-alpha', 'ws-beta']);
                const nextRole = pick(rng, ['owner', 'member', 'viewer']);
                roleState[targetWs] = nextRole;
                db.prepare('UPDATE workspace_members SET role=? WHERE workspace_id=? AND user_id=?').run(nextRole, targetWs, w.user.id);
                await syncWorkspaceToRp(targetWs, ++wsVersion, { role: nextRole });
            } else if (action === 6) {
                const latestTok = g.tokens.at(-1);
                const liveNow = latestTok.exp > Math.floor(clock / 1000);
                const otherWs = g.wsId === 'ws-alpha' ? 'ws-beta' : 'ws-alpha';

                await assert.rejects(
                    callRp(latestTok.jwt, { wsId: otherWs, dpopKey: latestTok.dpopKey }),
                    err => err.status === 401 || err.status === 403
                );

                if (g.revoked || !liveNow || !roleState[g.wsId]) {
                    await assert.rejects(
                        callRp(latestTok.jwt, { wsId: g.wsId, dpopKey: latestTok.dpopKey }),
                        err => err.status === 401 || err.status === 403
                    );
                } else {
                    const proof = latestTok.dpopKey
                        ? await latestTok.dpopKey.proof({ htm: 'POST', htu: MCP_RESOURCE, accessToken: latestTok.jwt, iat: Math.floor(clock / 1000) })
                        : null;
                    const authCtx = await callRp(latestTok.jwt, { wsId: g.wsId, dpopKey: latestTok.dpopKey, customProof: proof });
                    const allowedByRole = new Set(ROLE_SCOPES[roleState[g.wsId]]);
                    for (const s of authCtx.effectiveScopes) {
                        assert.ok(allowedByRole.has(s), `INVARIANT 2: scope ${s} escaped role ${roleState[g.wsId]}`);
                        assert.ok(g.approvedScopes.has(s), `INVARIANT 2: scope ${s} escaped grant`);
                    }
                    if (proof) {
                        await assert.rejects(
                            callRp(latestTok.jwt, { wsId: g.wsId, dpopKey: latestTok.dpopKey, customProof: proof }),
                            err => err.status === 401 && err.code === 'invalid_token'
                        );
                    }
                }
            } else if (action === 7) {
                const latestTok = g.tokens.at(-1);
                const liveNow = latestTok.exp > Math.floor(clock / 1000);
                const intro = await (await w.form('/introspect', { token: latestTok.jwt }, '', { authorization: basic() })).json();
                if (g.revoked || !liveNow || !roleState[g.wsId]) {
                    assert.equal(intro.active, false, 'INVARIANT 1: revoked/expired token must introspect active:false');
                } else {
                    assert.equal(intro.active, true);
                    assert.equal(intro.workspace_id, g.wsId);
                }
            } else if (action === 8) {
                if (!g.revoked && grants.filter(x => !x.revoked).length > 1) {
                    const res = await w.form('/v1/grants/revoke', { grant_id: g.id }, '', { authorization: basic() });
                    assert.equal(res.status, 200);
                    g.revoked = true;
                    await drainRevocationsToRp();
                }
            } else {
                if (grants.filter(x => !x.revoked).length < 3) {
                    const wsId = pick(rng, ['ws-alpha', 'ws-beta']);
                    if (roleState[wsId]) {
                        const scopePool = pick(rng, [['read'], ['read', 'write'], ['read', 'write', 'admin']]);
                        const bindKey = pick(rng, [null, keyA, keyB]);
                        const useDevice = rng() < 0.35;
                        const { tokens, code, deviceCode } = await issueGrant({ wsId, scopes: scopePool, useDevice, bindKey });
                        const c = decodeJwt(tokens.access_token);
                        grants.push({
                            id: c.grant_id, wsId, approvedScopes: new Set(scopePool), dpopKey: bindKey,
                            latestRefresh: tokens.refresh_token, spentRefreshes: [],
                            tokens: [{ jwt: tokens.access_token, exp: c.exp, scopes: c.scope.split(' '), dpopKey: bindKey }],
                            revoked: false, code, deviceCode
                        });
                    }
                }
            }
        }
    }

    // Close ws-beta -> all ws-beta grants immediately fail RP + /introspect!
    db.exec("UPDATE workspaces SET status='closed' WHERE id='ws-beta'");
    roleState['ws-beta'] = null;
    await syncWorkspaceToRp('ws-beta', ++wsVersion, { status: 'closed', role: null });
    for (const g of grants.filter(x => x.wsId === 'ws-beta')) {
        const latestTok = g.tokens.at(-1);
        const intro = await (await w.form('/introspect', { token: latestTok.jwt }, '', { authorization: basic() })).json();
        assert.equal(intro.active, false, 'closed workspace token must introspect active:false');
        await assert.rejects(callRp(latestTok.jwt, { wsId: 'ws-beta', dpopKey: latestTok.dpopKey }), err => err.status === 401 || err.status === 403);
    }

    // Block user on server + deliver user-blocked effect to RP -> all remaining grants immediately fail!
    db.prepare("UPDATE users SET status='blocked' WHERE id=?").run(w.user.id);
    await rpStorage.applyBackchannelEffect({
        kind: 'user',
        claims: { jti: 'user-block-ev-1', sub: w.user.id, event: 'user-blocked', toe: Math.floor(clock / 1000) }
    }, { now: clock });
    for (const g of grants.filter(x => !x.revoked && x.wsId === 'ws-alpha')) {
        const latestTok = g.tokens.at(-1);
        const intro = await (await w.form('/introspect', { token: latestTok.jwt }, '', { authorization: basic() })).json();
        assert.equal(intro.active, false, 'disabled user token must introspect active:false');
        await assert.rejects(callRp(latestTok.jwt, { wsId: 'ws-alpha', dpopKey: latestTok.dpopKey }), err => err.status === 401);
    }

    assert.equal(opsExecuted, 600);
    assert.ok(grants.length >= 6, 'multi-seed simulation exercised multiple full grant lifecycles');
});
