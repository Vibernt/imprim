// Self-serve GDPR / CCPA account data export (GET /account/export) and profile UI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { world, login } from './support/world.mjs';
import { enrolMfa } from './support/admin.mjs';
import { agentWorld } from './support/agents.mjs';
import { forgetRealms } from '../apps/server/src/realms/realm.mjs';

const jarOf = (...parts) => parts.filter(Boolean).join('; ');
const csrfOf = jar => jar.match(/__Host-vi_csrf=([^;]+)/)[1];
const form = (w, path, body, cookie) => w.call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: w.env.ISSUER, cookie },
    body: new URLSearchParams(body)
});

test('GET /account/export refuses unauthenticated requests with 401', async t => {
    const w = await world(t);
    const res = await w.call('/account/export', { headers: { accept: 'application/json' } });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('content-disposition'), null);
});

test('GET /account/export returns attachment headers, complete non-secret user data, audit log, and zero secrets', async t => {
    const w = await agentWorld(t);
    const { tokens } = await w.grant();
    const jar = w.cookie, csrf = w.csrf;
    const now = Date.now();
    const userRow = w.env.DB.db.prepare("SELECT id, email FROM users WHERE email='person@example.com'").get();
    const userId = userRow.id;

    // Set display_name and locale, enrol TOTP MFA, seed password hash, passkey, trusted device, and workspace membership.
    w.env.DB.db.prepare("UPDATE users SET display_name='Ada Lovelace', locale='de' WHERE id=?").run(userId);
    const mfa = await enrolMfa(w, jar, csrf);

    const passwordSalt = 'super_secret_password_salt_9876543210';
    const passwordHash = 'super_secret_password_hash_abcdef0123456789';
    w.env.DB.db.prepare('INSERT INTO user_passwords(user_id,algorithm,iterations,salt,hash,created,updated) VALUES(?,?,?,?,?,?,?)')
        .run(userId, 'pbkdf2-sha256', 100000, passwordSalt, passwordHash, now - 5000, now - 5000);

    const passkeyId = 'cred-secret-id-xyz-112233';
    const passkeyPub = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'passkey_secret_x_material_998877', y: 'passkey_secret_y_material_998877' });
    w.env.DB.db.prepare('INSERT INTO webauthn_credentials(id,realm_id,user_id,public_key,alg,sign_count,backup_eligible,name,created,last_used) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(passkeyId, 'default', userId, passkeyPub, -7, 3, 1, 'MacBook Touch ID', now - 4000, now - 1000);

    const trustedDeviceHash = 'a'.repeat(64);
    w.env.DB.db.prepare('INSERT INTO trusted_devices(hash,user_id,client_id,name,created,last_used,expires_at) VALUES(?,?,?,?,?,?,?)')
        .run(trustedDeviceHash, userId, 'app', 'Safari on macOS', now - 3000, now - 500, now + 86400000);

    w.env.DB.db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,status,personal_owner,version,created) VALUES('ws-ada','default','team','Analytical Engine','active',NULL,1,?)")
        .run(now - 6000);
    w.env.DB.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws-ada',?,'owner',?,?)")
        .run(userId, now - 6000, now - 6000);

    // Brand realm display name to confirm realm-derived filename (e.g. "Example Brand" -> "example-brand-account-export.json").
    w.env.DB.db.prepare("UPDATE realms SET display_name='Example Brand' WHERE id='default'").run();
    forgetRealms(w.env);

    const res = await w.call('/account/export', { headers: { cookie: jar } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="example-brand-account-export.json"');
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const rawText = await res.text();
    const data = JSON.parse(rawText);

    // Schema & top-level completeness
    assert.equal(data.schema, 'imprim-account-export-v1');
    assert.ok(Date.parse(data.exported_at));

    // Profile
    assert.equal(data.profile.id, userId);
    assert.equal(data.profile.email, 'person@example.com');
    assert.equal(data.profile.email_verified, true);
    assert.equal(data.profile.display_name, 'Ada Lovelace');
    assert.equal(data.profile.locale, 'de');
    assert.equal(data.profile.status, 'active');
    assert.ok(Date.parse(data.profile.created_at));

    // Workspaces
    assert.equal(data.workspaces.length, 1);
    assert.equal(data.workspaces[0].workspace_id, 'ws-ada');
    assert.equal(data.workspaces[0].name, 'Analytical Engine');
    assert.equal(data.workspaces[0].kind, 'team');
    assert.equal(data.workspaces[0].role, 'owner');

    // Sessions (non-secret metadata only)
    assert.ok(data.sessions.length >= 1);
    for (const s of data.sessions) {
        assert.ok(s.method);
        assert.ok(Date.parse(s.created_at));
        assert.ok(Date.parse(s.expires_at));
        assert.equal('sid' in s, false);
        assert.equal('hash' in s, false);
        assert.equal('csrf_hash' in s, false);
    }

    // Trusted devices (non-secret metadata only)
    assert.equal(data.devices.length, 1);
    assert.equal(data.devices[0].name, 'Safari on macOS');
    assert.equal('hash' in data.devices[0], false);

    // MFA factors (TOTP + passkey, non-secret metadata only)
    assert.equal(data.mfa_factors.length, 2);
    assert.ok(data.mfa_factors.some(f => f.type === 'totp' && typeof f.name === 'string' && f.name.length > 0));
    assert.ok(data.mfa_factors.some(f => f.type === 'passkey' && f.name === 'MacBook Touch ID'));
    for (const f of data.mfa_factors) {
        assert.deepEqual(Object.keys(f).sort(), ['created_at', 'last_used_at', 'name', 'type']);
    }

    // App & agent grants
    assert.ok(data.app_grants.some(g => g.kind === 'app' && g.client_id === 'app'));
    const agentGrant = data.app_grants.find(g => g.kind === 'agent' && g.client_id === 'app');
    assert.ok(agentGrant);
    assert.equal(agentGrant.status, 'active');
    assert.ok(Array.isArray(agentGrant.scopes) && agentGrant.scopes.length > 0);

    // Recent audit events
    assert.ok(Array.isArray(data.recent_audit));
    assert.ok(data.recent_audit.length >= 1);
    for (const a of data.recent_audit) assert.deepEqual(Object.keys(a).sort(), ['created_at', 'event']);

    // Audit row written for account_exported with opaque '{}' detail
    const exportAudit = w.env.DB.db.prepare("SELECT actor, detail FROM audit WHERE event='account_exported' AND actor=?").get(userId);
    assert.ok(exportAudit);
    assert.equal(exportAudit.actor, userId);
    assert.equal(exportAudit.detail, '{}');

    // STRICT NEGATIVE SECRET LEAKAGE ASSERTIONS
    const dbSession = w.env.DB.db.prepare('SELECT hash, sid, csrf_hash FROM sessions WHERE user_id=?').get(userId);
    const dbFactor = w.env.DB.db.prepare('SELECT id, sealed_secret FROM mfa_factors WHERE user_id=?').get(userId);
    const dbRecovery = w.env.DB.db.prepare('SELECT hash FROM recovery_codes WHERE user_id=?').all(userId);
    const dbRefresh = w.env.DB.db.prepare('SELECT hash FROM agent_refresh_tokens').all();
    const dbKeys = w.env.DB.db.prepare('SELECT kid, sealed_jwk FROM signing_keys').all();
    const rawSessionCookie = jar.match(/__Host-vi_session=([^;]+)/)[1];

    assert.ok(dbRecovery.length >= 1, 'recovery codes present in DB for negative leakage check');
    assert.ok(dbKeys.length >= 1, 'signing keys present in DB for negative leakage check');
    const forbidden = [
        passwordSalt,
        passwordHash,
        mfa.secret,
        mfa.secret.replace(/\s+/g, ''),
        ...(Array.isArray(mfa.recovery) ? mfa.recovery : Array.isArray(mfa.codes) ? mfa.codes : []),
        dbFactor.sealed_secret,
        dbFactor.id,
        ...dbRecovery.map(r => r.hash),
        dbSession.hash,
        dbSession.sid,
        dbSession.csrf_hash,
        rawSessionCookie,
        csrf,
        trustedDeviceHash,
        passkeyId,
        passkeyPub,
        'passkey_secret_x_material_998877',
        'passkey_secret_y_material_998877',
        tokens.refresh_token,
        tokens.access_token,
        ...dbRefresh.map(r => r.hash),
        ...dbKeys.map(k => k.sealed_jwk),
        ...dbKeys.map(k => k.kid)
    ].filter(Boolean);

    for (const secret of forbidden) {
        assert.equal(rawText.includes(secret), false, `export leaked secret/internal value (${secret.slice(0, 12)}…)`);
    }
});

test('GET /account/export strictly isolates data across users', async t => {
    const w = await world(t);
    const alice = await login(w, t, 'alice@example.com');
    const bob = await login(w, t, 'bob@example.com');
    const aliceJar = jarOf(alice.flow.cookie, alice.cookie);
    const bobJar = jarOf(bob.flow.cookie, bob.cookie);
    const aliceId = w.env.DB.db.prepare("SELECT id FROM users WHERE email='alice@example.com'").get().id;
    const bobId = w.env.DB.db.prepare("SELECT id FROM users WHERE email='bob@example.com'").get().id;
    const now = Date.now();

    w.env.DB.db.prepare("UPDATE users SET display_name='Alice Only' WHERE id=?").run(aliceId);
    w.env.DB.db.prepare("UPDATE users SET display_name='Bob Secret Name' WHERE id=?").run(bobId);
    w.env.DB.db.prepare("INSERT INTO workspaces(id,realm_id,kind,name,status,personal_owner,version,created) VALUES('ws-bob','default','team','Bob Private Team','active',NULL,1,?)").run(now);
    w.env.DB.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created,updated) VALUES('ws-bob',?,'owner',?,?)").run(bobId, now, now);
    w.env.DB.db.prepare("INSERT INTO trusted_devices(hash,user_id,client_id,name,created,last_used,expires_at) VALUES(?,?,?,?,?,?,?)")
        .run('b'.repeat(64), bobId, 'app', 'Bob Private Laptop', now, now, now + 86400000);
    w.env.DB.db.prepare("INSERT INTO webauthn_credentials(id,realm_id,user_id,public_key,alg,sign_count,backup_eligible,name,created,last_used) VALUES('bob-cred','default',?,'{\"kty\":\"EC\"}',-7,0,0,'Bob YubiKey',?,?)")
        .run(bobId, now, now);
    w.env.DB.db.prepare("INSERT INTO audit(event,actor,detail,created,realm_id) VALUES('bob_only_event',?,'{}',?,'default')").run(bobId, now);

    const aliceRes = await w.call('/account/export', { headers: { cookie: aliceJar } });
    assert.equal(aliceRes.status, 200);
    const aliceRaw = await aliceRes.text();
    const aliceData = JSON.parse(aliceRaw);
    assert.equal(aliceData.profile.email, 'alice@example.com');
    assert.equal(aliceData.workspaces.length, 0);
    assert.equal(aliceData.devices.length, 0);
    assert.equal(aliceData.mfa_factors.length, 0);
    for (const leak of [bobId, 'bob@example.com', 'Bob Secret Name', 'ws-bob', 'Bob Private Team', 'Bob Private Laptop', 'Bob YubiKey', 'bob_only_event']) {
        assert.equal(aliceRaw.includes(leak), false, `Alice export leaked Bob data: ${leak}`);
    }

    const bobRes = await w.call('/account/export', { headers: { cookie: bobJar } });
    assert.equal(bobRes.status, 200);
    const bobRaw = await bobRes.text();
    const bobData = JSON.parse(bobRaw);
    assert.equal(bobData.profile.email, 'bob@example.com');
    assert.equal(bobData.workspaces[0].workspace_id, 'ws-bob');
    assert.equal(bobRaw.includes('alice@example.com'), false);
    assert.equal(bobRaw.includes('Alice Only'), false);
});

test('account profile view renders Export your data right above Delete account with updated deletion notice', async t => {
    const w = await world(t);
    const { flow, cookie } = await login(w, t, 'person@example.com');
    const jar = jarOf(flow.cookie, cookie);
    const res = await form(w, '/account/profile', { csrf: csrfOf(jar), display_name: 'Ada' }, jar);
    assert.equal(res.status, 200);
    const html = await res.text();
    const exportIdx = html.indexOf('id="export"');
    const deleteIdx = html.indexOf('id="delete"');
    assert.ok(exportIdx > 0, 'renders export section');
    assert.ok(deleteIdx > exportIdx, 'renders export section directly above delete section');
    assert.match(html, /href="\/account\/export"/);
    assert.match(html, /Download account data/);
    assert.match(html, /notifies connected apps to remove your personal data/);
    assert.match(html, /Download your data first/);
});
