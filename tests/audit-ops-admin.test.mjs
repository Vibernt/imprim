// Deep audit regression tests: C1 (sealing key), C2 (outbox backoff/batch), #21 (indexes/retention/delivery),
// #16/#17/#18/M4 (admin RBAC, merge admissions, delete/merge cleanup), #19 (email change roster & atomicity),
// M1/M2/M3/M7 (mutationEnvironment, realms/saveAdmin, legacy workspace close, session placeName, _headers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { world, login, turnstile } from './support/world.mjs';
import { agentWorld } from './support/agents.mjs';
import { adminLogin, clientConfig, enrolMfa } from './support/admin.mjs';
import { accountSession } from './support/account-api.mjs';
import { seal, unseal, sha256 } from '../apps/server/src/lib/crypto.mjs';
import { signingKey, jwksDocument, forgetJwks } from '../apps/server/src/oidc/keys.mjs';
import { dispatchOutbox } from '../apps/server/src/services/outbox.mjs';
import { expireBacklog, recordDeliveryError, deliveryWindowMs } from '../apps/server/src/services/outbox-expiry.mjs';
import { cleanDeliveryHistory, cleanRetentionHistory } from '../apps/server/src/services/retention.mjs';
import { queue, scheduled } from '../apps/server/src/services/maintenance.mjs';
import { clientDelivery } from '../apps/server/src/admin/delivery.mjs';
import { ensureUser } from '../apps/server/src/services/admission.mjs';
import { issueSession } from '../apps/server/src/auth/session.mjs';

const day = 86400000;
const jarOf = (...parts) => parts.filter(Boolean).join('; ');
const csrfOf = jar => jar.match(/__Host-vi_csrf=([^;]+)/)[1];
const form = (w, path, body, cookie, headers = {}) => w.call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie, ...headers },
    body: new URLSearchParams(body)
});

// --- C1: SEALING_KEY fail-closed & SEALING_KEY_PREVIOUS ---

test('C1: unauthenticated JWKS fails closed on wrong SEALING_KEY without retiring keys and recovers via SEALING_KEY_PREVIOUS', async t => {
    const w = await world(t);
    const initial = await (await w.call('/.well-known/jwks.json')).json();
    assert.equal(initial.keys.length, 2);
    const originalKey = w.env.SEALING_KEY;
    const totpSealed = await seal(w.env, 'JBSWY3DPEHPK3PXP', 'mfa-factor:f1');

    // Wrong SEALING_KEY: fail closed with 503, never retire healthy keys, rate-limit audit noise.
    w.env.SEALING_KEY = 'ef'.repeat(32);
    forgetJwks(w.env);
    for (let i = 0; i < 3; i++) {
        const res = await w.call('/.well-known/jwks.json');
        assert.equal(res.status, 503);
        assert.equal((await res.json()).error, 'key_unavailable');
    }
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM signing_keys WHERE retired_at IS NOT NULL').get().n, 0);
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM signing_keys').get().n, 2);
    assert.equal(w.env.DB.db.prepare("SELECT count(*) n FROM audit WHERE event='oidc_key_unreadable'").get().n, 1);

    // Malformed SEALING_KEY_PREVIOUS is rejected with 503 key_config.
    w.env.SEALING_KEY_PREVIOUS = 'not-64-hex';
    await assert.rejects(unseal(w.env, totpSealed, 'mfa-factor:f1'), error => error.code === 'key_config' && error.status === 503);

    // Valid SEALING_KEY_PREVIOUS unseals both existing signing keys and TOTP secrets; new seals use current SEALING_KEY.
    w.env.SEALING_KEY_PREVIOUS = originalKey;
    forgetJwks(w.env);
    const recovered = await w.call('/.well-known/jwks.json');
    assert.equal(recovered.status, 200);
    assert.deepEqual((await recovered.json()).keys.map(k => k.kid).sort(), initial.keys.map(k => k.kid).sort());
    assert.equal(await unseal(w.env, totpSealed, 'mfa-factor:f1'), 'JBSWY3DPEHPK3PXP');
    const newlySealed = await seal(w.env, 'NEWSECRET', 'mfa-factor:f2');
    delete w.env.SEALING_KEY_PREVIOUS;
    assert.equal(await unseal(w.env, newlySealed, 'mfa-factor:f2'), 'NEWSECRET');

    // Restoring original SEALING_KEY recovers cleanly without SEALING_KEY_PREVIOUS.
    w.env.SEALING_KEY = originalKey;
    forgetJwks(w.env);
    assert.equal((await w.call('/.well-known/jwks.json')).status, 200);
    assert.equal((await signingKey(w.env)).kid, initial.keys.find(k => k.alg === 'ES256').kid);
});

test('C1: structural public-key mismatch retires only the corrupt row', async t => {
    const w = await world(t);
    const key = await signingKey(w.env);
    w.env.DB.db.prepare('UPDATE signing_keys SET public_jwk=? WHERE kid=?').run('{"kty":"EC","crv":"P-256","x":"tampered","y":"tampered"}', key.kid);
    const replacement = await signingKey(w.env);
    assert.notEqual(replacement.kid, key.kid);
    assert.ok(w.env.DB.db.prepare('SELECT retired_at FROM signing_keys WHERE kid=?').get(key.kid).retired_at);
    assert.equal(w.env.DB.db.prepare("SELECT count(*) n FROM signing_keys WHERE alg='ES256'").get().n, 2);
});

// --- C2: Outbox exponential backoff, sendBatch, batched expireBacklog & safe queue() ---

test('C2: exponential backoff tracks attempts/next_attempt_at and gates dispatchOutbox', async t => {
    const w = await world(t);
    let now = 1_700_000_000_000;
    t.mock.method(Date, 'now', () => now);
    w.env.DB.db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created) VALUES(?,?,?,?)').run('ev1', 'app', 'u1', now);
    const expectedDelays = [15000, 30000, 60000, 120000, 240000, 480000, 960000, 1920000, 3600000, 3600000];
    for (const [idx, expected] of expectedDelays.entries()) {
        const res = await recordDeliveryError(w.env, 'logout_outbox', 'ev1', { code: 'backchannel_failed', httpStatus: 503 }, now);
        assert.equal(res.attempts, idx + 1);
        assert.equal(res.delayMs, expected);
        const row = w.env.DB.db.prepare('SELECT attempts,last_attempt_at,next_attempt_at FROM logout_outbox WHERE id=?').get('ev1');
        assert.equal(row.attempts, idx + 1);
        assert.equal(row.last_attempt_at, now);
        assert.equal(row.next_attempt_at, now + expected);
    }
    // Reset to 1st backoff (15s) and verify dispatchOutbox skips until next_attempt_at arrives.
    w.env.DB.db.prepare('UPDATE logout_outbox SET attempts=1,queued_at=0,next_attempt_at=? WHERE id=?').run(now + 15000, 'ev1');
    const batches = [];
    w.env.LOGOUT_QUEUE = { async sendBatch(items) { batches.push(items); } };
    await dispatchOutbox(w.env, 'logout_outbox', 'human_logout');
    assert.equal(batches.length, 0, 'must not enqueue while in backoff window');
    now += 15000;
    await dispatchOutbox(w.env, 'logout_outbox', 'human_logout');
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], [{ body: { type: 'human_logout', event_id: 'ev1' } }]);
});

test('C2: dispatchOutbox uses sendBatch, caps at 500 per tick, and expireBacklog expires in set-based batches', async t => {
    const w = await world(t);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const insert = w.env.DB.db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created) VALUES(?,?,?,?)');
    for (let i = 0; i < 520; i++) insert.run('due-' + String(i).padStart(3, '0'), 'app', 'u1', now);
    const batches = [];
    w.env.LOGOUT_QUEUE = { async sendBatch(items) { batches.push(items); } };
    await dispatchOutbox(w.env, 'logout_outbox', 'human_logout');
    assert.equal(batches.length, 5, '500 rows in 5 batches of 100');
    assert.equal(batches.flat().length, 500);
    assert.equal(w.env.DB.db.prepare('SELECT count(*) n FROM logout_outbox WHERE queued_at IS NOT NULL').get().n, 500);
    // Second tick drains remaining 20 rows.
    await dispatchOutbox(w.env, 'logout_outbox', 'human_logout');
    assert.equal(batches.length, 6);
    assert.equal(batches.at(-1).length, 20);

    // Expire backlog in set-based batches capped at 500.
    for (let i = 0; i < 510; i++) insert.run('old-' + String(i).padStart(3, '0'), 'app', 'u1', now - deliveryWindowMs - 10);
    await expireBacklog(w.env, 'logout_outbox', now);
    assert.equal(w.env.DB.db.prepare("SELECT count(*) n FROM logout_outbox WHERE delivery_state='expired'").get().n, 500);
    assert.equal(w.env.DB.db.prepare("SELECT count(*) n FROM audit WHERE event='backchannel_expired'").get().n, 500);
    const sample = JSON.parse(w.env.DB.db.prepare("SELECT detail FROM audit WHERE event='backchannel_expired' LIMIT 1").get().detail);
    assert.equal(sample.client_id, 'app');
    assert.equal(sample.event_kind, 'human_logout');
    await expireBacklog(w.env, 'logout_outbox', now);
    assert.equal(w.env.DB.db.prepare("SELECT count(*) n FROM logout_outbox WHERE delivery_state='expired'").get().n, 510);
});

test('C2: queue() retries even if recordDeliveryError hits transient D1 error and isolates sibling messages', async t => {
    const w = await world(t);
    w.env.DB.db.exec("UPDATE clients SET backchannel_uri='https://app.example/backchannel' WHERE id='app'");
    const now = Date.now();
    w.env.DB.db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created) VALUES(?,?,?,?)').run('fail-ev', 'app', 'u1', now);
    w.env.DB.db.prepare('INSERT INTO logout_outbox(id,client_id,user_id,created) VALUES(?,?,?,?)').run('ok-ev', 'app', 'u1', now);
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
        const token = new URLSearchParams(init.body).get('logout_token');
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
        return new Response(null, { status: claims.jti === 'fail-ev' ? 503 : 204 });
    });
    const origPrepare = w.env.DB.prepare;
    w.env.DB.prepare = sql => sql.includes('SET last_error=?, last_attempt_at=?')
        ? { bind: () => ({ first: async () => { throw new Error('D1 transient write error'); } }) }
        : origPrepare(sql);
    const outcomes = {};
    await queue({
        messages: ['fail-ev', 'ok-ev'].map(id => ({
            body: { type: 'human_logout', event_id: id },
            ack() { outcomes[id] = 'ack'; },
            retry(opts) { outcomes[id] = opts; }
        }))
    }, w.env);
    assert.deepEqual(outcomes['fail-ev'], { delaySeconds: 15 });
    assert.equal(outcomes['ok-ev'], 'ack');
});

// --- #21: Indexes, full retention sweeps, bounded admin delivery ---

test('#21: 0038 indexes exist, retention sweeps all 4 outboxes & stale tables, and clientDelivery bounds at 200', async t => {
    const w = await world(t);
    const db = w.env.DB.db;
    const indexes = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    for (const expected of [
        'magic_links_request', 'magic_links_realm_email', 'codes_session', 'access_tokens_session',
        'agent_codes_session', 'agent_codes_grant', 'mfa_factors_unconfirmed', 'email_changes_user',
        'audit_realm_actor_event', 'audit_realm_event_id', 'service_clients_realm_accountable',
        'service_clients_realm_id', 'machine_client_requests_expiry', 'workspace_invitations_expiry',
        'logout_outbox_client_undelivered', 'logout_outbox_dispatch',
        'agent_revocation_outbox_app_undelivered', 'agent_revocation_outbox_dispatch',
        'user_event_outbox_client_undelivered', 'user_event_outbox_dispatch',
        'workspace_event_outbox_client_undelivered', 'workspace_event_outbox_dispatch'
    ]) assert.ok(indexes.has(expected), `missing index ${expected}`);

    const now = Date.now();
    const ancient32 = now - 32 * day, ancient95 = now - 95 * day, recent = now - 5 * day;
    const u = await ensureUser(w.env, 'ret@example.com');
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('ws1','default','team','W',?)").run(now);
    // Expired outbox rows in all 4 tables.
    db.prepare("INSERT INTO logout_outbox(id,client_id,user_id,created,delivery_state) VALUES('lo-old','app',?,?,'expired'),('lo-new','app',?,?,'expired')").run(u.id, ancient32, u.id, recent);
    db.prepare("INSERT INTO agent_revocation_outbox(id,grant_id,app_id,user_id,resource,uri,created,delivery_state) VALUES('ar-old','g','app',?,'r','u',?,'expired'),('ar-new','g','app',?,'r','u',?,'expired')").run(u.id, ancient32, u.id, recent);
    db.prepare("INSERT INTO user_event_outbox(id,client_id,user_id,event,created,delivery_state) VALUES('ue-old','app',?,'user-blocked',?,'expired'),('ue-new','app',?,'user-blocked',?,'expired')").run(u.id, ancient32, u.id, recent);
    db.prepare("INSERT INTO workspace_event_outbox(id,client_id,workspace_id,event,version,created,delivery_state) VALUES('we-old','app','ws1','workspace-updated',1,?,'expired'),('we-new','app','ws1','workspace-updated',2,?,'expired')").run(ancient32, recent);
    // Stale machine_client_requests, workspace_invitations, signup_requests, seen_devices.
    db.prepare("INSERT INTO machine_client_requests(id,realm_id,app_id,workspace_id,name,jwks,scopes,resources,status,created,expires_at) VALUES('mcr-old','default','app','ws1','m','{}','[]','[]','expired',?,?),('mcr-new','default','app','ws1','m','{}','[]','[]','pending',?,?)")
        .run(ancient32, ancient32, now, now + day);
    db.prepare("INSERT INTO workspace_invitations(id,workspace_id,email,role,created,expires_at,revoked_at) VALUES('wi-exp','ws1','a@e.com','member',?,?,NULL),('wi-rev','ws1','b@e.com','member',?,?,?),('wi-open','ws1','c@e.com','member',?,?,NULL)")
        .run(ancient32, ancient32, ancient32, now + day, ancient32, now, now + day);
    db.prepare("INSERT INTO signup_requests(id,realm_id,client_id,product,email,workspace_name,locale,status,created,verified_at,decided_at) VALUES('sr-old','default','app','p','a@e.com','W','en','declined',?,?,?),('sr-pend','default','app','p','b@e.com','W','en','pending',?,?,NULL)")
        .run(ancient95, ancient95, ancient95, ancient95, ancient95);
    db.prepare("INSERT INTO seen_devices(user_id,device_hash,last_seen) VALUES(?,'old-dev',?),(?,'new-dev',?)").run(u.id, ancient95, u.id, recent);

    await cleanDeliveryHistory(w.env, now);
    await cleanRetentionHistory(w.env, now);
    for (const [table, keep] of [['logout_outbox', 'lo-new'], ['agent_revocation_outbox', 'ar-new'], ['user_event_outbox', 'ue-new'], ['workspace_event_outbox', 'we-new']]) {
        assert.deepEqual(db.prepare(`SELECT id FROM ${table}`).all().map(r => r.id), [keep], table);
    }
    assert.deepEqual(db.prepare('SELECT id FROM machine_client_requests').all().map(r => r.id), ['mcr-new']);
    assert.deepEqual(db.prepare('SELECT id FROM workspace_invitations').all().map(r => r.id), ['wi-open']);
    assert.deepEqual(db.prepare('SELECT id FROM signup_requests').all().map(r => r.id), ['sr-pend']);
    assert.deepEqual(db.prepare('SELECT device_hash FROM seen_devices').all().map(r => r.device_hash), ['new-dev']);

    // clientDelivery includes workspace_event_outbox and bounds events at 200 while counts stay exact.
    const insertWe = db.prepare("INSERT INTO workspace_event_outbox(id,client_id,workspace_id,event,version,created,delivery_state) VALUES(?,'app','ws1','workspace-updated',1,?,?)");
    for (let i = 0; i < 210; i++) insertWe.run('w-' + String(i).padStart(3, '0'), now + i, i < 5 ? 'expired' : 'pending');
    const del = await clientDelivery(w.env, 'app');
    assert.equal(del.events.length, 200);
    assert.equal(del.counts.undelivered, 205);
    assert.equal(del.counts.expired, 9); // 5 new + 4 '*-new' above
    assert.ok(del.events.some(e => e.kind === 'workspace_event'));
});

// --- #16, #17, #18, M4: Admin RBAC, merge admissions, delete/merge cleanup ---

test('#16: realm admin cannot merge into a platform admin or revoke a platform admin session', async t => {
    const w = await world(t); turnstile(t);
    const db = w.env.DB.db;
    const boss = await ensureUser(w.env, 'boss@example.com');
    const victim = await ensureUser(w.env, 'victim@example.com');
    const { session: bossSession } = await issueSession(w.env, boss, 'email');
    db.prepare("INSERT INTO admins(realm_id,email,role,created) VALUES('default','boss@example.com','platform',0)").run();
    db.prepare("UPDATE admins SET role='realm' WHERE email='admin@example.com'").run();
    const admin = await adminLogin(w);

    // Realm admin cannot merge victim INTO platform admin boss.
    const mergeIntoBoss = await admin.post(`users/${victim.id}/merge`, { surviving_id: boss.id, confirm_source_email: victim.email });
    assert.equal(mergeIntoBoss.status, 403);
    assert.equal((await mergeIntoBoss.json()).error, 'access_denied');
    assert.equal(db.prepare('SELECT status FROM users WHERE id=?').get(victim.id).status, 'active');

    // Realm admin cannot revoke platform admin boss's session.
    const revokeBoss = await admin.post(`users/${boss.id}/revoke-session`, { sid: bossSession.sid });
    assert.equal(revokeBoss.status, 403);
    assert.equal((await revokeBoss.json()).error, 'access_denied');
    assert.ok(db.prepare('SELECT 1 FROM sessions WHERE sid=?').get(bossSession.sid));

    // Concurrent promotion of target to platform admin fails atomically inside DB.batch.
    const origBatch = w.env.DB.batch.bind(w.env.DB);
    w.env.DB.batch = async stmts => {
        db.prepare("INSERT OR REPLACE INTO admins(realm_id,email,role,created) VALUES('default',?,'platform',0)").run(victim.email);
        w.env.DB.batch = origBatch;
        return origBatch(stmts);
    };
    const raceBlock = await admin.post(`users/${victim.id}/block`);
    assert.equal(raceBlock.status, 409);
    assert.equal(db.prepare('SELECT status FROM users WHERE id=?').get(victim.id).status, 'active');
});

test('#17/#18: merge copies only app admissions, skips platform survivor, refuses workspace member, and purges credentials', async t => {
    const w = await world(t); turnstile(t);
    const db = w.env.DB.db;
    const admin = await adminLogin(w);
    const src = await ensureUser(w.env, 'src@example.com');
    const dst = await ensureUser(w.env, 'dst@example.com');
    const now = Date.now();
    // Seed credentials and both app & workspace admissions on source.
    db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'app',?,'app'),(?,'other',?,'workspace')").run(src.id, now, src.id, now);
    db.prepare("INSERT INTO user_passwords(user_id,algorithm,iterations,salt,hash,created,updated) VALUES(?,'pbkdf2-sha256',100000,'s','h',?,?)").run(src.id, now, now);
    db.prepare("INSERT INTO mfa_factors(id,user_id,type,name,sealed_secret,confirmed,created) VALUES('f1',?,'totp','t','{}',1,?)").run(src.id, now);
    db.prepare("INSERT INTO recovery_codes(user_id,hash,created) VALUES(?,'rc',?)").run(src.id, now);
    db.prepare("INSERT INTO webauthn_credentials(id,realm_id,user_id,public_key,alg,name,created) VALUES('pk1','default',?,'{}',-7,'Key',?)").run(src.id, now);
    db.prepare("INSERT INTO trusted_devices(hash,user_id,client_id,name,created,last_used,expires_at) VALUES(?,?,'app','b',?,?,?)").run('a'.repeat(64), src.id, now, now, now + day);
    db.prepare("INSERT INTO email_changes(hash,user_id,new_email,browser_hash,expires_at) VALUES('ec1',?,'x@e.com','bh',?)").run(src.id, now + day);
    db.prepare("INSERT INTO seen_devices(user_id,device_hash,last_seen) VALUES(?,'sd1',?)").run(src.id, now);
    db.prepare("INSERT INTO user_identities(provider,provider_id,user_id,login,created) VALUES('github','g1',?,'src',?)").run(src.id, now);

    // If source belongs to an active workspace, merge is refused with 409 workspace_member.
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('ws-m','default','team','T',?)").run(now);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws-m',?,'member',?,?)").run(src.id, now, now);
    const refused = await admin.post(`users/${src.id}/merge`, { surviving_id: dst.id, confirm_source_email: src.email });
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error, 'workspace_member');

    // Remove workspace membership -> merge succeeds.
    db.prepare("DELETE FROM workspace_members WHERE workspace_id='ws-m'").run();
    const ok = await admin.post(`users/${src.id}/merge`, { surviving_id: dst.id, confirm_source_email: src.email });
    assert.equal(ok.status, 200, await ok.clone().text());

    // Only source='app' admission copied to survivor; workspace admission not copied; source credentials purged.
    assert.deepEqual(db.prepare('SELECT client_id,source FROM client_admissions WHERE user_id=?').all(dst.id).map(r => [r.client_id, r.source]), [['app', 'app']]);
    assert.equal(db.prepare("SELECT user_id FROM user_identities WHERE provider='github'").get().user_id, dst.id);
    for (const table of ['user_passwords', 'mfa_factors', 'recovery_codes', 'webauthn_credentials', 'trusted_devices', 'client_admissions', 'email_changes', 'seen_devices']) {
        assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE user_id=?`).get(src.id).n, 0, table);
    }

    // Merging into a platform admin never copies admissions onto them.
    const src2 = await ensureUser(w.env, 'src2@example.com');
    const plat = await ensureUser(w.env, 'plat@example.com');
    db.prepare("INSERT INTO admins(realm_id,email,role,created) VALUES('default','plat@example.com','platform',0)").run();
    db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'app',?,'app')").run(src2.id, now);
    const mergedToPlat = await admin.post(`users/${src2.id}/merge`, { surviving_id: plat.id, confirm_source_email: src2.email });
    assert.equal(mergedToPlat.status, 200);
    assert.equal(db.prepare('SELECT count(*) n FROM client_admissions WHERE user_id=?').get(plat.id).n, 0);
});

test('#18/M4: admin delete and self-service deleteAccount enforce last_owner, clean workspaces & purge credentials', async t => {
    const w = await world(t); turnstile(t);
    const db = w.env.DB.db;
    const now = Date.now();
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE clients SET workspaces='shared',product='notes',backchannel_uri='https://app.example/bc' WHERE id='app';`);
    const admin = await adminLogin(w);
    const u1 = await ensureUser(w.env, 'u1@example.com');
    const coOwner = await ensureUser(w.env, 'co@example.com');
    // u1 is sole owner of team1 and owns personal1.
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('team1','default','team','Team 1',?)").run(now);
    db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES('team1','notes',?)").run(now);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('team1',?,'owner',?,?)").run(u1.id, now, now);
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,personal_owner,created) VALUES('pers1','default','personal','Solo',?,?)").run(u1.id, now);
    db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES('pers1','notes',?)").run(now);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('pers1',?,'owner',?,?)").run(u1.id, now, now);
    db.prepare("INSERT INTO user_identities(provider,provider_id,user_id,login,created) VALUES('github','u1gh',?,'u1',?)").run(u1.id, now);
    db.prepare("INSERT INTO email_changes(hash,user_id,new_email,browser_hash,expires_at) VALUES('ec-u1',?,'n@e.com','b',?)").run(u1.id, now + day);
    db.prepare("INSERT INTO seen_devices(user_id,device_hash,last_seen) VALUES(?,'sd-u1',?)").run(u1.id, now);

    // Refused as sole owner of team1.
    const soleRes = await admin.post(`users/${u1.id}/delete`);
    assert.equal(soleRes.status, 409);
    assert.equal((await soleRes.json()).error, 'last_owner');

    // Add a co-owner -> admin delete succeeds, removes u1 from team1, closes pers1, emits events & purges credentials.
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('team1',?,'owner',?,?)").run(coOwner.id, now, now);
    const delRes = await admin.post(`users/${u1.id}/delete`);
    assert.equal(delRes.status, 200, await delRes.clone().text());
    assert.equal(db.prepare("SELECT count(*) n FROM workspace_members WHERE workspace_id='team1' AND user_id=?").get(u1.id).n, 0);
    assert.equal(db.prepare("SELECT status FROM workspaces WHERE id='pers1'").get().status, 'closed');
    assert.deepEqual(db.prepare("SELECT workspace_id,event FROM workspace_event_outbox ORDER BY workspace_id").all().map(r => [r.workspace_id, r.event]), [
        ['pers1', 'workspace-closed'], ['team1', 'workspace-member-removed']
    ]);
    for (const table of ['user_identities', 'email_changes', 'seen_devices']) {
        assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE user_id=?`).get(u1.id).n, 0, table);
    }

    // Self-service deleteAccount: refuses sole team owner, cleans team + personal + email_changes + seen_devices when co-owner exists.
    const self = await login(w, t, 'self@example.com');
    const jar = jarOf(self.flow.cookie, self.cookie);
    const selfUser = db.prepare("SELECT id FROM users WHERE email='self@example.com'").get();
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('team2','default','team','Team 2',?)").run(now);
    db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES('team2','notes',?)").run(now);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('team2',?,'owner',?,?)").run(selfUser.id, now, now);
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,personal_owner,created) VALUES('pers2','default','personal','Solo2',?,?)").run(selfUser.id, now);
    db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES('pers2','notes',?)").run(now);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('pers2',?,'owner',?,?)").run(selfUser.id, now, now);
    db.prepare("INSERT INTO email_changes(hash,user_id,new_email,browser_hash,expires_at) VALUES('ec-s',?,'n2@e.com','b',?)").run(selfUser.id, now + day);
    db.prepare("INSERT INTO seen_devices(user_id,device_hash,last_seen) VALUES(?,'sd-s',?)").run(selfUser.id, now);

    const selfBlocked = await form(w, '/account/delete', { csrf: csrfOf(jar), confirm_email: 'self@example.com' }, jar);
    assert.equal(selfBlocked.status, 409);
    assert.equal((await selfBlocked.json()).error, 'last_owner');

    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('team2',?,'owner',?,?)").run(coOwner.id, now, now);
    const selfDeleted = await form(w, '/account/delete', { csrf: csrfOf(jar), confirm_email: 'self@example.com' }, jar);
    assert.equal(selfDeleted.status, 303);
    assert.equal(db.prepare("SELECT count(*) n FROM workspace_members WHERE workspace_id='team2' AND user_id=?").get(selfUser.id).n, 0);
    assert.equal(db.prepare("SELECT status FROM workspaces WHERE id='pers2'").get().status, 'closed');
    assert.equal(db.prepare('SELECT count(*) n FROM email_changes WHERE user_id=?').get(selfUser.id).n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM seen_devices WHERE user_id=?').get(selfUser.id).n, 0);
    assert.ok(db.prepare("SELECT 1 FROM workspace_event_outbox WHERE workspace_id='team2' AND event='workspace-member-removed'").get());
    assert.ok(db.prepare("SELECT 1 FROM workspace_event_outbox WHERE workspace_id='pers2' AND event='workspace-closed'").get());
});

// --- #19: Email change admin-roster protection & atomic confirmation ---

test('#19: self-service email change refuses admins and platform roster targets, and confirmation is atomic', async t => {
    const w = await world(t);
    const db = w.env.DB.db;
    const person = await login(w, t, 'member@example.com');
    const jar = jarOf(person.flow.cookie, person.cookie);

    // Target is on platform roster -> 403 access_denied.
    const toPlatform = await form(w, '/account/email', { csrf: csrfOf(jar), new_email: 'admin@example.com' }, jar);
    assert.equal(toPlatform.status, 403);
    assert.equal((await toPlatform.json()).error, 'access_denied');

    // Start valid change to a regular address.
    const started = await form(w, '/account/email', { csrf: csrfOf(jar), new_email: 'fresh@example.com' }, jar);
    assert.equal(started.status, 200);
    await w.drain();
    const token = new URL(w.mails.find(m => m.to === 'fresh@example.com').text.match(/(\/account\/email\/confirm\?token=[A-Za-z0-9_-]+)/)[1], w.env.ISSUER).searchParams.get('token');

    // If transient DB error happens during batch confirmation, link is NOT burned and retry succeeds.
    const origBatch = w.env.DB.batch.bind(w.env.DB);
    w.env.DB.batch = async () => { w.env.DB.batch = origBatch; throw new Error('transient D1 fault'); };
    assert.equal((await form(w, '/account/email/confirm', { csrf: csrfOf(jar), token }, jar)).status, 500);
    assert.equal(db.prepare('SELECT count(*) n FROM email_changes').get().n, 1, 'link must not be burned on transient failure');

    // If user is promoted onto admins roster before confirming, confirm is refused 403 access_denied.
    db.prepare("INSERT INTO admins(realm_id,email,role,created) VALUES('default','member@example.com','realm',0)").run();
    const adminStart = await form(w, '/account/email', { csrf: csrfOf(jar), new_email: 'other2@example.com' }, jar);
    assert.equal(adminStart.status, 403);
    assert.equal((await adminStart.json()).error, 'access_denied');
    const adminConfirm = await form(w, '/account/email/confirm', { csrf: csrfOf(jar), token }, jar);
    assert.equal(adminConfirm.status, 403);
    assert.equal((await adminConfirm.json()).error, 'access_denied');

    // Remove from admins roster, add new_email to platform roster -> confirm refused 403 access_denied.
    db.prepare("DELETE FROM admins WHERE email='member@example.com'").run();
    db.prepare("INSERT INTO admins(realm_id,email,role,created) VALUES('default','fresh@example.com','platform',0)").run();
    const platConfirm = await form(w, '/account/email/confirm', { csrf: csrfOf(jar), token }, jar);
    assert.equal(platConfirm.status, 403);
    assert.equal((await platConfirm.json()).error, 'access_denied');

    // Remove platform restriction -> link still intact and succeeds atomically!
    db.prepare("DELETE FROM admins WHERE email='fresh@example.com'").run();
    const confirmed = await form(w, '/account/email/confirm', { csrf: csrfOf(jar), token }, jar);
    assert.equal(confirmed.status, 303);
    assert.equal(db.prepare("SELECT email FROM users WHERE email='fresh@example.com'").get().email, 'fresh@example.com');
});

// --- M1, M2, M3, M7: mutationEnvironment, saveAdmin, saveRealm, legacy workspace close, placeName, _headers ---

test('M1: mutationEnvironment preserves domain conflict messages while still catching session revocation', async t => {
    const w = await world(t); turnstile(t);
    const admin = await adminLogin(w);
    const created = await (await admin.post('clients', clientConfig)).json();
    const origBatch = w.env.DB.batch.bind(w.env.DB);
    // Simulate concurrent version bump (admin session remains valid).
    w.env.DB.batch = async stmts => {
        w.env.DB.db.exec("UPDATE clients SET version=version+1 WHERE id='notes'");
        w.env.DB.batch = origBatch;
        return origBatch(stmts);
    };
    const domainConflict = await admin.post('clients/notes', { version: created.client.version, signup_policy: 'open' });
    assert.equal(domainConflict.status, 409);
    assert.equal((await domainConflict.json()).error_description, 'Client changed; reload before editing.');

    // Now simulate admin session revocation during batch -> auth conflict message.
    const latest = await (await admin.get('clients/notes')).json();
    w.env.DB.batch = async stmts => {
        w.env.DB.db.exec('UPDATE sessions SET admin_until=0 WHERE admin_until IS NOT NULL');
        w.env.DB.batch = origBatch;
        return origBatch(stmts);
    };
    const authConflict = await admin.post('clients/notes', { version: latest.version, signup_policy: 'open' });
    assert.equal(authConflict.status, 409);
    assert.equal((await authConflict.json()).error_description, 'Authorization or account changed; reload and reauthenticate.');
});

test('M2: saveRealm rejects control chars; saveAdmin enforces platformAppUserGuard, ends access & masks audit email', async t => {
    const w = await world(t); turnstile(t);
    const db = w.env.DB.db;
    const queued = [];
    w.env.LOGOUT_QUEUE = { async sendBatch(items) { queued.push(...items.map(i => i.body)); } };
    const admin = await adminLogin(w);

    // Control characters/newlines rejected in display_name.
    for (const badName of ['Line1\nLine2', 'Bad\rName', 'Null\x00Byte']) {
        const res = await admin.post('realms', { id: 'badrealm', issuer: 'https://bad.example.test', display_name: badName });
        assert.equal(res.status, 400);
    }

    // User with app admission & active session cannot be promoted to platform without allow_app_user.
    const appUser = await ensureUser(w.env, 'appuser@example.com');
    const { session } = await issueSession(w.env, appUser, 'email');
    db.prepare("INSERT INTO client_admissions(user_id,client_id,created,source) VALUES(?,'app',?,'app')").run(appUser.id, Date.now());
    db.prepare("INSERT INTO app_sessions(client_id,user_id,sid,created) VALUES('app',?,?,?)").run(appUser.id, session.sid, Date.now());
    const refused = await admin.post('realms/default/admins', { email: appUser.email, role: 'platform' });
    assert.equal(refused.status, 409);
    assert.equal(db.prepare("SELECT 1 FROM admins WHERE email=?").get(appUser.email), undefined);

    // With allow_app_user: true -> promotes, atomically ends sessions/admissions, queues back-channel logout, masks audit email.
    const promoted = await admin.post('realms/default/admins', { email: appUser.email, role: 'platform', allow_app_user: true });
    assert.equal(promoted.status, 200, await promoted.clone().text());
    await w.drain();
    assert.equal(db.prepare('SELECT count(*) n FROM sessions WHERE user_id=?').get(appUser.id).n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM client_admissions WHERE user_id=?').get(appUser.id).n, 0);
    assert.equal(queued.filter(e => e.type === 'human_logout').length, 1);

    const setAudit = JSON.parse(db.prepare("SELECT detail FROM audit WHERE event='admin_roster_set' ORDER BY id DESC LIMIT 1").get().detail);
    assert.equal(setAudit.role, 'platform');
    assert.equal(setAudit.email, 'a***@example.com');
    assert.equal(setAudit.email_hash, await sha256('appuser@example.com'));

    // Removal also records masked email + email_hash.
    assert.equal((await admin.post('realms/default/admins', { email: appUser.email, role: null })).status, 200);
    const remAudit = JSON.parse(db.prepare("SELECT detail FROM audit WHERE event='admin_roster_remove' ORDER BY id DESC LIMIT 1").get().detail);
    assert.equal(remAudit.role, null);
    assert.equal(remAudit.email, 'a***@example.com');
    assert.equal(remAudit.email_hash, await sha256('appuser@example.com'));
});

test('M3: legacy workspace form close requires matching workspace name confirmation', async t => {
    const w = await world(t); turnstile(t);
    const db = w.env.DB.db;
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on') WHERE id='default';
        UPDATE admins SET role='realm';
        UPDATE clients SET workspaces='shared',product='notes',initiate_login_uri='https://notes.example/start',backchannel_uri='https://notes.example/bc' WHERE id='app';`);
    const admin = await adminLogin(w);
    const created = await (await admin.post('workspaces', { name: 'Alpha Team', products: ['notes'], first_owner_email: 'admin@example.com' })).json();
    const id = created.workspace_id;
    const postForm = fields => w.call(`/admin/workspaces/${id}/close`, {
        method: 'POST',
        headers: { cookie: admin.cookie, origin: w.env.ISSUER, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf: admin.csrf, ...fields })
    });
    assert.equal((await postForm({})).status, 400);
    assert.equal((await postForm({ confirm: 'alpha team' })).status, 400);
    assert.equal(db.prepare('SELECT status FROM workspaces WHERE id=?').get(id).status, 'active');
    const closed = await postForm({ confirm: 'Alpha Team' });
    assert.equal(closed.status, 303);
    assert.equal(db.prepare('SELECT status FROM workspaces WHERE id=?').get(id).status, 'closed');
});

test('M7: account sessions localize ISO country codes and _headers sets HSTS and Referrer-Policy', async t => {
    const w = await world(t);
    const acct = await accountSession(w);
    w.env.DB.db.prepare('UPDATE sessions SET location=? WHERE sid=?').run('London, GB', acct.session.sid);
    const enRes = await (await w.call('/v1/account/sessions', { headers: { cookie: acct.cookie } })).json();
    assert.equal(enRes.sessions[0].location, 'London, United Kingdom');

    w.env.DB.db.prepare("UPDATE realms SET config=json_set(config,'$.branding.languages',json('[\"en\",\"es\"]')) WHERE id='default'").run();
    w.env.DB.db.prepare("UPDATE users SET locale='es' WHERE id=?").run(acct.user.id);
    const esRes = await (await w.call('/v1/account/sessions', { headers: { cookie: acct.cookie } })).json();
    assert.equal(esRes.sessions[0].location, 'London, Reino Unido');

    const headersFile = await readFile(new URL('../apps/server/public/_headers', import.meta.url), 'utf8');
    for (const block of ['/fire/*', '/imprim/*', '/ui/static/*']) {
        const section = headersFile.slice(headersFile.indexOf(block));
        const nextBlock = section.indexOf('\n/', 1);
        const body = nextBlock === -1 ? section : section.slice(0, nextBlock);
        assert.match(body, /Strict-Transport-Security:\s*max-age=31536000/, block);
        assert.match(body, /Referrer-Policy:\s*same-origin/, block);
    }
});
