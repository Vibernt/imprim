// Regression tests for the 7 pre-release review faults and 2 maintainer decisions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { world, turnstile } from './support/world.mjs';
import { adminLogin } from './support/admin.mjs';
import { ensureUser } from '../apps/server/src/services/admission.mjs';
import { issueSession } from '../apps/server/src/auth/session.mjs';
import { cleanRetentionHistory } from '../apps/server/src/services/retention.mjs';
import { composeEmail } from '../apps/server/src/services/email/send.mjs';
import { jwksDocument, signingKey } from '../apps/server/src/oidc/keys.mjs';
import { seal } from '../apps/server/src/lib/crypto.mjs';
import { liveService } from '../apps/server/src/machines/workspace-clients.mjs';
import { saveRealmBranding } from '../apps/server/src/admin/branding.mjs';
import { mutationEnvironment } from '../apps/server/src/admin/auth.mjs';
import { deleteAccount } from '../apps/server/src/account/profile.mjs';

test('review 1: retention preserves at least one seen_devices row per active user so returning after 90+ days still triggers new sign-in alert', async t => {
    const w = await world(t), db = w.env.DB.db;
    const user = await ensureUser(w.env, 'returning@example.com');
    const now = Date.now();
    const old1 = now - 120 * 86400000, old2 = now - 95 * 86400000;
    db.prepare('INSERT INTO seen_devices(user_id,device_hash,last_seen) VALUES(?,?,?)').run(user.id, 'old-device-1', old1);
    db.prepare('INSERT INTO seen_devices(user_id,device_hash,last_seen) VALUES(?,?,?)').run(user.id, 'old-device-2', old2);
    await cleanRetentionHistory(w.env, now);
    const remaining = db.prepare('SELECT device_hash FROM seen_devices WHERE user_id=?').all(user.id);
    assert.deepEqual(remaining.map(r => r.device_hash), ['old-device-2'], 'prunes stale extras while keeping newest anchor row');

    // Signing in from an unknown device after >90 days away MUST still send the new sign-in alert.
    const pending = [];
    const env = { ...w.env, REQUEST: { device: 'Safari on iOS', location: 'London, GB' }, CTX: { waitUntil: p => pending.push(p) } };
    await issueSession(env, user, 'email');
    await Promise.all(pending);
    assert.equal(w.mails.length, 1);
    assert.match(w.mails[0].subject, /new sign-in/i);
});

test('review 2: HTML email button puts padding on the <a> link itself so the full button area is clickable', async t => {
    const w = await world(t);
    const mail = await composeEmail(w.env, {
        kind: 'sign_in_link', to: 'p@example.com', locale: 'en',
        links: { link: 'https://id.example.com/login#token=abc' }
    });
    const tdMatch = mail.html.match(/<td class="im-button"[^>]*>/);
    const aMatch = mail.html.match(/<a class="im-button-text"[^>]*>/);
    assert.ok(tdMatch && aMatch);
    assert.ok(!tdMatch[0].includes('padding:'), 'td must not hold button padding that shrinks clickable anchor');
    assert.ok(aMatch[0].includes('display:inline-block;padding:12px 22px;'), 'anchor must carry full button padding');
});

test('review 3: block+unblock and merge preserve the kept user’s workspace machine clients while permanent delete disables them', async t => {
    turnstile(t);
    const w = await world(t), db = w.env.DB.db;
    const admin = await adminLogin(w);
    const survivor = await ensureUser(w.env, 'kept@example.com');
    const duplicate = await ensureUser(w.env, 'dup@example.com');
    const now = Date.now();
    db.prepare("UPDATE realms SET config=json_set(config,'$.workspaces','on')").run();
    db.prepare("UPDATE clients SET workspaces='shared',product='notes',agent_access='on',agent_resource_prefixes='[\"https://app.example/\"]' WHERE id='app'").run();
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,created) VALUES('ws_team','default','team','Team',?)").run(now);
    db.prepare("INSERT INTO workspace_products(workspace_id,product,created) VALUES('ws_team','notes',?)").run(now);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws_team',?,'owner',?,?)").run(survivor.id, now, now);
    const seedMachine = (id, accountable) => db.prepare(`INSERT INTO service_clients
        (id,realm_id,name,app_id,resource_prefixes,scopes,jwks,owner_email,status,created,updated,source,workspace_id,accountable_user_id,expires_at)
        VALUES(?,'default','Bot','app','["https://app.example/mcp"]','["read"]','{"keys":[]}','ops@example.com','active',?,?,'workspace','ws_team',?,?)`)
        .run(id, now, now, accountable, now + 86400000);
    seedMachine('ws-m1', survivor.id);

    // Block stops liveService dynamically without mutating status='disabled'; unblock restores it without re-approval.
    assert.equal((await admin.post(`users/${survivor.id}/block`, {})).status, 200);
    assert.equal(await liveService(w.env, 'ws-m1'), null);
    assert.equal(db.prepare("SELECT status FROM service_clients WHERE id='ws-m1'").get().status, 'active');
    assert.equal((await admin.post(`users/${survivor.id}/unblock`, {})).status, 200);
    assert.ok(await liveService(w.env, 'ws-m1'));

    // Merging duplicate into survivor keeps survivor's machine client active and permanently disables duplicate's machine client.
    seedMachine('ws-m2', duplicate.id);
    const merged = await admin.post(`users/${duplicate.id}/merge`, { surviving_id: survivor.id, confirm_source_email: duplicate.email });
    assert.equal(merged.status, 200, await merged.clone().text());
    assert.equal(db.prepare("SELECT status FROM service_clients WHERE id='ws-m1'").get().status, 'active');
    assert.ok(await liveService(w.env, 'ws-m1'));
    assert.equal(db.prepare("SELECT status FROM service_clients WHERE id='ws-m2'").get().status, 'disabled');

    // Permanent deletion disables the deleted user's machine client.
    const doomed = await ensureUser(w.env, 'doomed@example.com');
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws_team',?,'admin',?,?)").run(doomed.id, now, now);
    seedMachine('ws-m3', doomed.id);
    assert.equal((await admin.post(`users/${doomed.id}/delete`, {})).status, 200);
    assert.equal(db.prepare("SELECT status FROM service_clients WHERE id='ws-m3'").get().status, 'disabled');
});

test('review 4: deleting a user (admin or self-service) respects workspace_holds on their personal workspace', async t => {
    turnstile(t);
    const w = await world(t), db = w.env.DB.db;
    const admin = await adminLogin(w);
    const person = await ensureUser(w.env, 'held-person@example.com');
    const now = Date.now();
    db.prepare("UPDATE realms SET config=json_set(config,'$.workspaces','on')").run();
    db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,personal_owner,created) VALUES('ws_pers','default','personal','Personal',?,?)").run(person.id, now);
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws_pers',?,'owner',?,?)").run(person.id, now, now);
    db.prepare("INSERT INTO workspace_holds(workspace_id,client_id,reason,created) VALUES('ws_pers','app','Unpaid balance',?)").run(now);

    // Admin delete is refused with 409 workspace_held and leaves both user and personal workspace active.
    const adminDel = await admin.post(`users/${person.id}/delete`, {});
    assert.equal(adminDel.status, 409);
    const adminErr = await adminDel.json();
    assert.equal(adminErr.error, 'workspace_held');
    assert.match(adminErr.error_description, /Unpaid balance/);
    assert.equal(db.prepare('SELECT status FROM users WHERE id=?').get(person.id).status, 'active');
    assert.equal(db.prepare("SELECT status FROM workspaces WHERE id='ws_pers'").get().status, 'active');

    // Self-service delete is also refused with 409 workspace_held.
    const { session } = await issueSession(w.env, person, 'email');
    await assert.rejects(
        deleteAccount(new Request(w.env.ISSUER + '/account/delete'), w.env, { waitUntil() {} }, session, { confirm_email: person.email }),
        err => err.status === 409 && err.code === 'workspace_held'
    );
    assert.equal(db.prepare("SELECT status FROM workspaces WHERE id='ws_pers'").get().status, 'active');

    // Removing the hold lets deletion succeed and closes the personal workspace.
    db.prepare("DELETE FROM workspace_holds WHERE workspace_id='ws_pers'").run();
    const ok = await admin.post(`users/${person.id}/delete`, {});
    assert.equal(ok.status, 200);
    assert.equal(db.prepare("SELECT status FROM workspaces WHERE id='ws_pers'").get().status, 'closed');
});

test('review 5: concurrent branding save returns 409 "Branding changed; reload" instead of 500', async t => {
    turnstile(t);
    const w = await world(t), db = w.env.DB.db;
    const admin = await adminLogin(w);
    const session = db.prepare('SELECT s.*,u.email,u.email_verified FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.admin_until IS NOT NULL').get();
    const writeEnv = mutationEnvironment(w.env, { ...session, role: 'platform' }, true);
    const origBatch = writeEnv.DB.batch.bind(writeEnv.DB);
    writeEnv.DB.batch = async statements => {
        // Simulate another admin winning the version increment between pre-read and batch commit.
        db.prepare("UPDATE realms SET version=version+1 WHERE id='default'").run();
        return origBatch(statements);
    };
    await assert.rejects(
        saveRealmBranding(writeEnv, session.user_id, { branding: { name: 'Race' }, version: 0 }),
        err => err.status === 409 && err.code === 'conflict' && /Branding changed; reload/i.test(err.message)
    );
});

test('review 6: MCP probe migration 0002 cleanly upgrades an existing 0001 database', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(new URL('../examples/mcp-probe/migrations/0001_probe.sql', import.meta.url), 'utf8'));
    db.prepare("INSERT INTO events(jti,kind,sub,received_at) VALUES('e1','logout','u1',1000)").run();
    db.prepare("INSERT INTO dpop_seen(jti,expires_at) VALUES('d1',2000)").run();
    db.exec(readFileSync(new URL('../examples/mcp-probe/migrations/0002_workspace_events_and_dpop.sql', import.meta.url), 'utf8'));
    assert.equal(db.prepare("SELECT kind FROM events WHERE jti='e1'").get().kind, 'logout');
    db.prepare("INSERT INTO events(jti,kind,sub,received_at) VALUES('e2','workspace',NULL,1001)").run();
    db.prepare("INSERT INTO dpop_seen(jkt,jti,expires_at) VALUES('k1','d2',3000),('k2','d2',3000)").run();
    assert.equal(db.prepare("SELECT count(*) AS n FROM dpop_seen WHERE jti='d2'").get().n, 2);
    db.close();
});

test('review decision 2: one damaged signing key is replaced automatically when another key opens, but wrong SEALING_KEY fails closed without retiring any keys', async t => {
    const w = await world(t), db = w.env.DB.db, now = Date.now();
    // Create both ES256 and RS256 keys under the real SEALING_KEY.
    await jwksDocument(w.env, now);
    const es = db.prepare("SELECT kid FROM signing_keys WHERE alg='ES256' AND retired_at IS NULL").get().kid;
    const rs = db.prepare("SELECT kid FROM signing_keys WHERE alg='RS256' AND retired_at IS NULL").get().kid;

    // Case A: Only the RS256 ciphertext is damaged (sealed with wrong key / tampered tag) while ES256 opens cleanly -> RS256 is retired & replaced.
    const damaged = await seal({ SEALING_KEY: 'fe'.repeat(32) }, '{"kty":"RSA"}', `oidc-signing-key:${rs}`);
    db.prepare('UPDATE signing_keys SET sealed_jwk=? WHERE kid=?').run(damaged, rs);
    const replacement = await signingKey(w.env, now, 'RS256');
    assert.notEqual(replacement.kid, rs);
    assert.ok(db.prepare('SELECT retired_at FROM signing_keys WHERE kid=?').get(rs).retired_at, 'single damaged key was retired');
    assert.equal(db.prepare('SELECT retired_at FROM signing_keys WHERE kid=?').get(es).retired_at, null, 'healthy ES256 key stays active');

    // Case B: Wrong SEALING_KEY (neither ES256 nor RS256 opens) -> stops with 503 and retires NOTHING.
    const goodKey = w.env.SEALING_KEY;
    w.env.SEALING_KEY = 'cd'.repeat(32);
    await assert.rejects(jwksDocument(w.env, now), err => err.status === 503 && err.code === 'key_unavailable');
    assert.equal(db.prepare('SELECT retired_at FROM signing_keys WHERE kid=?').get(es).retired_at, null);
    assert.equal(db.prepare('SELECT retired_at FROM signing_keys WHERE kid=?').get(replacement.kid).retired_at, null);
    w.env.SEALING_KEY = goodKey;
    assert.equal((await signingKey(w.env, now, 'ES256')).kid, es);
    assert.equal((await signingKey(w.env, now, 'RS256')).kid, replacement.kid);
});
