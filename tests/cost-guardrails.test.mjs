// Regression tests for Cloudflare D1/Queue/cron cost guardrails:
// - Zero full-table SCANs across outbox dispatch/expiry, retention sweeps, sweepGrants, and admin user listing
// - Outbox partial covering indexes selected for all 4 outbox tables
// - Single-scheduler queue backoff (ack after durable D1 error record, clear queued_at, no DLQ flooding)
// - Cron cadence gating (1-min outbox only, 15-min keySweep + short expiry, hourly long-term retention)
// - P1 write throttling (last_used 5-min throttle on agent/service tokens, no-op keySweep writes skipped)
import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './support/world.mjs';
import { agentWorld } from './support/agents.mjs';
import worker from '../apps/server/src/worker.mjs';
import { scheduled, queue } from '../apps/server/src/services/maintenance.mjs';
import { dispatchOutbox } from '../apps/server/src/services/outbox.mjs';
import { keySweep, signingKey } from '../apps/server/src/oidc/keys.mjs';
import { usageStatements } from '../apps/server/src/agents/grants.mjs';

const DAY = 86400000;
const OUTBOXES = ['logout_outbox', 'agent_revocation_outbox', 'user_event_outbox', 'workspace_event_outbox'];
const EXPIRY_TABLES = [
    'magic_links', 'oauth_states', 'auth_requests', 'codes', 'access_tokens', 'consumed_codes', 'sessions',
    'invitations', 'rate_limits', 'agent_codes', 'agent_metadata_cache', 'agent_consumed_codes', 'agent_assertions',
    'webauthn_challenges', 'email_changes', 'dpop_proofs'
];

test('EXPLAIN QUERY PLAN verifies ZERO table SCANs across outbox, retention, sweepGrants, expiry, and admin user queries', async t => {
    const w = await world(t);
    const db = w.env.DB.db;
    const planOf = sql => db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(r => r.detail).join(' | ');

    // P0 #3: All 4 outbox dispatch & backlog expiry queries MUST use the partial covering *_pending_id index.
    for (const table of OUTBOXES) {
        const dispatchPlan = planOf(`SELECT id FROM ${table}
            WHERE delivered_at IS NULL AND delivery_state!='expired'
              AND (queued_at IS NULL OR queued_at<=?)
              AND (next_attempt_at IS NULL OR next_attempt_at<=?)
              AND id>?
            ORDER BY id LIMIT ?`);
        assert.doesNotMatch(dispatchPlan, /\bSCAN\b/, `dispatchOutbox(${table}): ${dispatchPlan}`);
        assert.match(dispatchPlan, new RegExp(`USING COVERING INDEX ${table}_pending_id`), `dispatchOutbox(${table}): ${dispatchPlan}`);

        const expirePlan = planOf(`SELECT id FROM ${table}
            WHERE delivered_at IS NULL AND delivery_state!='expired' AND created<=? AND id>?
            ORDER BY id LIMIT ?`);
        assert.doesNotMatch(expirePlan, /\bSCAN\b/, `expireBacklog(${table}): ${expirePlan}`);
        assert.match(expirePlan, new RegExp(`USING COVERING INDEX ${table}_pending_id`), `expireBacklog(${table}): ${expirePlan}`);

        const deliveredCleanPlan = planOf(`SELECT id FROM ${table} WHERE delivered_at<? ORDER BY delivered_at,id LIMIT 500`);
        assert.doesNotMatch(deliveredCleanPlan, /\bSCAN\b/, `cleanDeliveryHistory delivered(${table}): ${deliveredCleanPlan}`);

        const expiredCleanPlan = planOf(`SELECT id FROM ${table} WHERE delivery_state='expired' AND created<=? ORDER BY created,id LIMIT 500`);
        assert.doesNotMatch(expiredCleanPlan, /\bSCAN\b/, `cleanDeliveryHistory expired(${table}): ${expiredCleanPlan}`);
    }

    // P0 #2: All 4 formerly full-scanning retention / sweepGrants queries MUST be 100% indexed.
    const indexedChecks = [
        ['sweepGrants revoked', 'SELECT id FROM agent_grants WHERE revoked_at IS NOT NULL AND revoked_at<=? LIMIT 500'],
        ['sweepGrants expired', 'SELECT id FROM agent_grants WHERE expires_at<=? LIMIT 500'],
        ['retention workspace_invitations expired', 'SELECT id FROM workspace_invitations WHERE expires_at<=? LIMIT 500'],
        ['retention workspace_invitations revoked', 'SELECT id FROM workspace_invitations WHERE revoked_at IS NOT NULL AND revoked_at<=? LIMIT 500'],
        ['retention workspace_invitations accepted', 'SELECT id FROM workspace_invitations WHERE accepted_at IS NOT NULL AND accepted_at<=? LIMIT 500'],
        ['retention signup_requests decided', "SELECT id FROM signup_requests WHERE status!='pending' AND decided_at IS NOT NULL AND decided_at<=? LIMIT 500"],
        ['retention signup_requests verified', "SELECT id FROM signup_requests WHERE status!='pending' AND decided_at IS NULL AND verified_at<=? LIMIT 500"],
        ['retention seen_devices', `SELECT d.rowid FROM seen_devices d WHERE d.last_seen<=?
            AND (EXISTS(SELECT 1 FROM seen_devices keep WHERE keep.user_id=d.user_id
                  AND (keep.last_seen>d.last_seen OR (keep.last_seen=d.last_seen AND keep.device_hash>d.device_hash)))
                 OR EXISTS(SELECT 1 FROM users u WHERE u.id=d.user_id AND u.status='deleted'))
            ORDER BY d.last_seen LIMIT 500`],
        ['retention machine_client_requests', 'SELECT id FROM machine_client_requests WHERE expires_at<=? ORDER BY expires_at,id LIMIT 500'],
        ['app_sessions expiry', 'SELECT rowid FROM app_sessions WHERE created<=? ORDER BY created,rowid LIMIT 500'],
        ['signup_requests expiry', "SELECT id FROM signup_requests WHERE status='pending' AND verified_at<=? ORDER BY verified_at LIMIT 5000"],
        ['agent_devices expiry', 'SELECT rowid FROM agent_devices WHERE expires_at<=? LIMIT 5000'],
        ['agent_clients idle', 'DELETE FROM agent_clients WHERE last_used<=? AND NOT EXISTS(SELECT 1 FROM agent_grants g WHERE g.client_id=agent_clients.id AND g.revoked_at IS NULL AND g.expires_at>?)'],
        ['trusted_devices expiry', 'SELECT rowid FROM trusted_devices WHERE expires_at<=? LIMIT 5000'],
        ['mfa_factors unconfirmed', 'SELECT rowid FROM mfa_factors WHERE confirmed=0 AND created<=? LIMIT 5000'],
        ['agent_refresh_tokens spent', 'SELECT rowid FROM agent_refresh_tokens WHERE spent_at IS NOT NULL AND spent_at<=? LIMIT 5000'],
        ['audit retention', 'SELECT id FROM audit WHERE created<=? ORDER BY created,id LIMIT 5000'],
        ...EXPIRY_TABLES.map(table => [`expiry(${table})`, `SELECT rowid FROM ${table} WHERE expires_at<=? LIMIT 5000`]),
    ];
    for (const [label, sql] of indexedChecks) {
        const plan = planOf(sql);
        assert.doesNotMatch(plan, /\bSCAN\b/, `${label}: ${plan}`);
    }

    // P1: admin users pagination uses users_realm_id without a temp B-tree sort.
    const usersPlan = planOf('SELECT id,email,display_name,status,created FROM users WHERE realm_id=? ORDER BY id DESC LIMIT 50');
    assert.doesNotMatch(usersPlan, /\bSCAN\b/, `admin users list: ${usersPlan}`);
    assert.doesNotMatch(usersPlan, /TEMP B-TREE/, `admin users list should avoid temp B-tree: ${usersPlan}`);
    assert.match(usersPlan, /USING INDEX users_realm_id/, `admin users list: ${usersPlan}`);
});

test('P0 #1: failed delivery clears queued_at, sets D1 next_attempt_at, acks queue message, and re-enqueues only when due', async t => {
    const w = await world(t);
    let now = 1_700_000_000_000;
    t.mock.method(Date, 'now', () => now);
    w.env.DB.db.exec("UPDATE clients SET backchannel_uri='https://app.example/backchannel' WHERE id='app'");
    w.env.DB.db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created,queued_at) VALUES(?,?,?,?,?)')
        .run('ev-retry', 'app', 'u1', now, now);
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));

    let acks = 0, retries = 0;
    await queue({
        messages: [{
            body: { type: 'human_logout', event_id: 'ev-retry' },
            ack() { acks++; },
            retry() { retries++; }
        }]
    }, w.env);
    assert.equal(acks, 1, 'must ack after durably recording backoff in D1');
    assert.equal(retries, 0, 'must not trigger duplicate Cloudflare Queue retry / DLQ');

    const row = w.env.DB.db.prepare('SELECT queued_at,attempts,next_attempt_at,last_error FROM logout_outbox WHERE id=?').get('ev-retry');
    assert.equal(row.queued_at, null, 'queued_at cleared once message leaves queue');
    assert.equal(row.attempts, 1);
    assert.equal(row.next_attempt_at, now + 15000);
    assert.match(row.last_error, /HTTP 503/);

    const sent = [];
    w.env.LOGOUT_QUEUE = { async sendBatch(items) { sent.push(...items); } };
    // Before next_attempt_at: dispatchOutbox must skip it.
    now += 14000;
    await dispatchOutbox(w.env, 'logout_outbox', 'human_logout');
    assert.equal(sent.length, 0);

    // At next_attempt_at (even within 60s of initial send, because queued_at was cleared): dispatches cleanly once.
    now += 1000;
    await dispatchOutbox(w.env, 'logout_outbox', 'human_logout');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], { body: { type: 'human_logout', event_id: 'ev-retry' } });
});

test('P0 #2: cron cadence runs outbox every minute, short expiry + keySweep every 15m, and long-term retention hourly', async t => {
    const w = await world(t);
    const now = 472_222 * 3_600_000; // exact hour boundary (minute 00)
    assert.equal(Math.floor(now / 60000) % 60, 0);
    t.mock.method(Date, 'now', () => now);
    const db = w.env.DB.db;
    db.prepare("INSERT INTO users(id,email,status,created) VALUES('u-cad','cadence@example.com','active',?)").run(now);
    const u = { id: 'u-cad' };
    const enqueued = [];
    w.env.LOGOUT_QUEUE = { async sendBatch(items) { enqueued.push(...items); } };

    // Seed 1 pending outbox row, 1 expired short-lived magic_link, and 1 35-day-old delivered outbox row.
    db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created) VALUES(?,?,?,?)').run('due-1', 'app', u.id, now);
    db.prepare("INSERT INTO magic_links(hash,email,request_id,browser_hash,expires_at,realm_id) VALUES('h1','a@e.com',NULL,'b1',?,'default')").run(now - 1000);
    db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created,delivered_at) VALUES(?,?,?,?,?)').run('old-del', 'app', u.id, now - 40 * DAY, now - 35 * DAY);

    // Minute 01: only dispatchDeliveries runs; short expiry and hourly retention are skipped.
    await worker.scheduled({ scheduledTime: now + 60000 }, w.env);
    assert.equal(enqueued.length, 1, 'minute 1 dispatches due outbox');
    assert.equal(db.prepare('SELECT count(*) n FROM magic_links').get().n, 1, 'minute 1 skips 15-min expiry sweep');
    assert.equal(db.prepare("SELECT count(*) n FROM logout_outbox WHERE id='old-del'").get().n, 1, 'minute 1 skips hourly retention');

    // Minute 15: short-lived expiry runs, hourly retention still skipped.
    await worker.scheduled({ scheduledTime: now + 15 * 60000 }, w.env);
    assert.equal(db.prepare('SELECT count(*) n FROM magic_links').get().n, 0, 'minute 15 cleans short-lived expiry tables');
    assert.equal(db.prepare("SELECT count(*) n FROM logout_outbox WHERE id='old-del'").get().n, 1, 'minute 15 skips hourly retention');

    // Minute 00: hourly retention runs and cleans 35-day-old delivered row.
    await worker.scheduled({ scheduledTime: now + 60 * 60000 }, w.env);
    assert.equal(db.prepare("SELECT count(*) n FROM logout_outbox WHERE id='old-del'").get().n, 0, 'minute 00 runs hourly retention');

    // Direct scheduled(env) call without scheduledTime runs all passes immediately.
    db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created,delivered_at) VALUES(?,?,?,?,?)').run('old-del-2', 'app', u.id, now - 40 * DAY, now - 35 * DAY);
    await scheduled(w.env);
    assert.equal(db.prepare("SELECT count(*) n FROM logout_outbox WHERE id='old-del-2'").get().n, 0);
});

test('P1: agent last_used is throttled to 5 minutes and idle keySweep executes zero D1 writes', async t => {
    const w = await agentWorld(t);
    let now = 1_700_000_000_000;
    t.mock.method(Date, 'now', () => now);
    await w.grant();
    const grantId = w.env.DB.db.prepare('SELECT id FROM agent_grants LIMIT 1').get().id;
    const initial = w.env.DB.db.prepare('SELECT last_used FROM agent_grants WHERE id=?').get(grantId).last_used;
    assert.equal(initial, now);

    // Refresh 60s later: usageStatements skips agent_grants UPDATE (within 5-min throttle).
    now += 60000;
    const grantRow = w.env.DB.db.prepare('SELECT * FROM agent_grants WHERE id=?').get(grantId);
    const stmts1 = usageStatements(w.env, grantRow, 'agent_refresh');
    await w.env.DB.batch(stmts1);
    assert.equal(w.env.DB.db.prepare('SELECT last_used FROM agent_grants WHERE id=?').get(grantId).last_used, initial, 'throttled within 5 min');

    // Refresh 6 minutes later: last_used updates.
    now += 5 * 60000;
    const stmts2 = usageStatements(w.env, grantRow, 'agent_refresh');
    await w.env.DB.batch(stmts2);
    assert.equal(w.env.DB.db.prepare('SELECT last_used FROM agent_grants WHERE id=?').get(grantId).last_used, now, 'updated after 5 min');

    // keySweep executes ZERO UPDATE/DELETE statements when signing_keys are healthy and not near rotation.
    await signingKey(w.env, now, 'ES256');
    await signingKey(w.env, now, 'RS256');
    const writes = [];
    const origPrepare = w.env.DB.prepare;
    w.env.DB.prepare = sql => {
        if (/^\s*(?:UPDATE|DELETE|INSERT)\b/i.test(sql)) writes.push(sql);
        return origPrepare(sql);
    };
    const res = await keySweep(w.env, now + 60000);
    assert.deepEqual(res, { rotated: false, deleted: 0 });
    assert.equal(writes.length, 0, `idle keySweep should execute 0 writes, got: ${writes.join('; ')}`);
});

test('P1: agent token refreshes perform zero D1 rate_limits writes and fail closed if AGENT_GRANT/CLIENT_LIMITER is missing', async t => {
    const w = await agentWorld(t);
    const { tokens } = await w.grant();
    const rateLimitWrites = [];
    const origPrepare = w.env.DB.prepare;
    w.env.DB.prepare = sql => {
        if (/rate_limits/i.test(sql) && /^\s*(?:INSERT|UPDATE)\b/i.test(sql)) rateLimitWrites.push(sql);
        return origPrepare(sql);
    };
    const r1 = await w.refresh(tokens.refresh_token);
    assert.equal(r1.status, 200);
    const next = (await r1.json()).refresh_token;
    assert.equal(rateLimitWrites.length, 0, 'default 3000 rate must perform 0 D1 rate_limits writes');

    // Custom high rate (>3000) also performs 0 D1 rate_limits writes and is not capped by AGENT_CLIENT_LIMITER.
    w.env.DB.db.exec("UPDATE clients SET agent_token_rate=50000 WHERE id='app'");
    w.env.AGENT_CLIENT_LIMITER = { async limit() { throw new Error('must not cap >3000 custom rate at 3000'); } };
    const r2 = await w.refresh(next);
    assert.equal(r2.status, 200);
    const next2 = (await r2.json()).refresh_token;
    assert.equal(rateLimitWrites.length, 0, 'custom rate must also perform 0 D1 rate_limits writes');

    // Missing bindings fail explicitly with 503 rate_limit_config (no silent D1 fallback).
    w.env.AGENT_GRANT_LIMITER = undefined;
    const missingGrant = await w.refresh(next2);
    assert.equal(missingGrant.status, 503);
    assert.equal((await missingGrant.json()).error, 'rate_limit_config');

    w.env.AGENT_GRANT_LIMITER = { async limit() { return { success: true }; } };
    w.env.AGENT_CLIENT_LIMITER = undefined;
    const missingClient = await w.refresh(next2);
    assert.equal(missingClient.status, 503);
    assert.equal((await missingClient.json()).error, 'rate_limit_config');
});
