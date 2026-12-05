// Bundle integrity, zero-Node-API verification, and real Cloudflare workerd runtime test for dist/imprim-worker.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

function findWorkerdBinary() {
    if (process.env.WORKERD_BIN && existsSync(process.env.WORKERD_BIN)) return process.env.WORKERD_BIN;
    const direct = spawnSync('which', ['workerd'], { encoding: 'utf8' });
    if (direct.status === 0 && direct.stdout.trim()) return direct.stdout.trim();
    const wrangler = spawnSync('which', ['wrangler'], { encoding: 'utf8' });
    if (wrangler.status === 0 && wrangler.stdout.trim()) {
        const real = spawnSync('realpath', [wrangler.stdout.trim()], { encoding: 'utf8' });
        if (real.status === 0 && real.stdout.trim()) {
            const base = resolve(dirname(real.stdout.trim()), '..', 'node_modules');
            for (const rel of [
                'workerd/bin/workerd',
                '@cloudflare/workerd-darwin-arm64/bin/workerd',
                '@cloudflare/workerd-darwin-64/bin/workerd',
                '@cloudflare/workerd-linux-64/bin/workerd',
                '@cloudflare/workerd-linux-arm64/bin/workerd'
            ]) {
                const candidate = join(base, rel);
                if (existsSync(candidate)) return candidate;
            }
        }
    }
    return null;
}

test('dist/imprim-worker.mjs and dist/imprim-worker.d.mts have valid SHA-256 headers and zero Node.js built-in imports', async () => {
    const raw = await readFile(new URL('../dist/imprim-worker.mjs', import.meta.url), 'utf8');
    const firstNewline = raw.indexOf('\n');
    const header = raw.slice(0, firstNewline);
    const body = raw.slice(firstNewline + 1);
    const match = header.match(/^\/\/ imprim-worker (\d+\.\d+\.\d+) body-sha256 ([0-9a-f]{64})$/);
    assert.ok(match, `expected SHA-256 pinning header, got: ${header}`);
    const actualHash = createHash('sha256').update(body).digest('hex');
    assert.equal(match[2], actualHash, 'body SHA-256 matches header');
    assert.ok(!/\bfrom\s+['"]node:/.test(body), 'must not import node:* built-ins');
    assert.ok(!/\brequire\s*\(/.test(body), 'must not call CommonJS require()');
    assert.ok(!/\bBuffer\b/.test(body), 'must not depend on Node Buffer');
    assert.ok(!/\bprocess\b/.test(body), 'must not depend on Node process');

    const rawTypes = await readFile(new URL('../dist/imprim-worker.d.mts', import.meta.url), 'utf8');
    const typesNl = rawTypes.indexOf('\n');
    const typesHeader = rawTypes.slice(0, typesNl);
    const typesBody = rawTypes.slice(typesNl + 1);
    const typesMatch = typesHeader.match(/^\/\/ imprim-worker (\d+\.\d+\.\d+) types-sha256 ([0-9a-f]{64})$/);
    assert.ok(typesMatch, `expected types SHA-256 header, got: ${typesHeader}`);
    assert.equal(typesMatch[1], match[1], 'types version matches bundle version');
    assert.equal(typesMatch[2], createHash('sha256').update(typesBody).digest('hex'), 'types SHA-256 matches header');
    assert.match(typesBody, /from '\.\/imprim-client\.mjs';/, 'vendored types import sibling ./imprim-client.mjs');
    assert.doesNotMatch(typesBody, /\.\.\/imprim-client/, 'vendored types do not reference repo-relative ../imprim-client');
});

test('dist/imprim-worker.mjs runs inside real Cloudflare workerd runtime (OIDC, sessions/CSRF, backchannel, MCP + DPoP, workspace sync)', async t => {
    const workerd = findWorkerdBinary();
    if (!workerd) {
        t.skip('workerd binary not installed in this environment (install wrangler or set WORKERD_BIN)');
        return;
    }

    // Generate an ES256 signing keypair for our local mock Imprim issuer.
    const signingPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubJwk = await crypto.subtle.exportKey('jwk', signingPair.publicKey);
    const kid = 'workerd-test-key-1';
    const b64u = v => Buffer.from(v).toString('base64url');
    const signJwt = async (header, payload) => {
        const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
        const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingPair.privateKey, new TextEncoder().encode(input));
        return `${input}.${b64u(sig)}`;
    };

    let lastNonce = null;
    const issuerOrigin = 'https://id.workerd.test';
    const appOrigin = 'https://app.workerd.test';
    const resourceUrl = `${appOrigin}/w/ws_1/mcp`;

    // Start local HTTP mock issuer reachable from workerd via loopback.
    const issuerServer = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        const sendJson = (obj, status = 200) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(obj));
        };
        if (u.pathname === '/.well-known/openid-configuration') {
            return sendJson({
                issuer: issuerOrigin,
                authorization_endpoint: `${issuerOrigin}/authorize`,
                token_endpoint: `${issuerOrigin}/token`,
                jwks_uri: `${issuerOrigin}/.well-known/jwks.json`,
                end_session_endpoint: `${issuerOrigin}/logout`,
                id_token_signing_alg_values_supported: ['ES256'],
                code_challenge_methods_supported: ['S256']
            });
        }
        if (u.pathname === '/.well-known/jwks.json') {
            return sendJson({ keys: [{ kty: pubJwk.kty, crv: pubJwk.crv, x: pubJwk.x, y: pubJwk.y, kid, use: 'sig', alg: 'ES256' }] });
        }
        if (u.pathname === '/token' && req.method === 'POST') {
            const nowSec = Math.floor(Date.now() / 1000);
            const idToken = await signJwt(
                { alg: 'ES256', typ: 'JWT', kid },
                { iss: issuerOrigin, aud: 'app-1', sub: 'u_workerd', email: 'workerd@example.com', email_verified: true, nonce: lastNonce, sid: 'sid_wd_1', auth_time: nowSec, iat: nowSec, exp: nowSec + 300 }
            );
            return sendJson({ token_type: 'Bearer', id_token: idToken, access_token: 'opaque-userinfo', expires_in: 300 });
        }
        if (u.pathname === '/v1/workspaces/ws_1') {
            return sendJson({ workspace_id: 'ws_1', name: 'Workerd Team', kind: 'team', status: 'active', products: ['demo'], version: 2 });
        }
        if (u.pathname === '/v1/workspaces/ws_1/members') {
            return sendJson({ members: [{ sub: 'u_workerd', email: 'workerd@example.com', role: 'viewer' }], next_cursor: null, version: 2 });
        }
        if (u.pathname === '/v1/memberships' && u.searchParams.get('sub') === 'u_workerd') {
            return sendJson({ memberships: [{ workspace_id: 'ws_1', name: 'Workerd Team', kind: 'team', products: ['demo'], version: 2, role: 'viewer' }] });
        }
        sendJson({ error: 'not_found' }, 404);
    });
    await new Promise(resolveListen => issuerServer.listen(0, '127.0.0.1', resolveListen));
    t.after(() => issuerServer.close());
    const issuerPort = issuerServer.address().port;

    const dir = await mkdtemp(join(tmpdir(), 'imprim-workerd-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const clientSrc = await readFile(new URL('../dist/imprim-client.mjs', import.meta.url), 'utf8');
    const workerAdapterSrc = await readFile(new URL('../dist/imprim-worker.mjs', import.meta.url), 'utf8');
    await writeFile(join(dir, 'imprim-client.mjs'), clientSrc);
    await writeFile(join(dir, 'imprim-worker.mjs'), workerAdapterSrc);

    const entrySrc = `
import { createClient } from './imprim-client.mjs';
import { createWorkerAuth, createMemoryStorage, WorkerAuthError } from './imprim-worker.mjs';

const storage = createMemoryStorage();
const ISSUER = '${issuerOrigin}';
const APP_ORIGIN = '${appOrigin}';

function makeAuth(env) {
  const client = createClient({
    issuer: ISSUER,
    clientId: 'app-1',
    clientSecret: 'sec-1',
    redirectUri: APP_ORIGIN + '/auth/callback',
    resourcePrefixes: [APP_ORIGIN + '/w/'],
    fetch: (url, init) => {
      const u = new URL(url);
      return env.ISSUER_SVC.fetch('http://issuer.internal' + u.pathname + u.search, init);
    }
  });
  return createWorkerAuth({
    client,
    issuer: ISSUER,
    origin: APP_ORIGIN,
    storage,
    mcp: {
      cors: true,
      cacheControl: 'no-store',
      roleScopes: { viewer: ['read-only'], member: ['read-only', 'write'] },
      resolveResource(req) {
        const path = new URL(req.url).pathname;
        if (path === '/.well-known/oauth-protected-resource/w/ws_1/mcp' || path === '/w/ws_1/mcp') {
          return {
            resource: APP_ORIGIN + '/w/ws_1/mcp',
            resourceMetadataUrl: APP_ORIGIN + '/.well-known/oauth-protected-resource/w/ws_1/mcp',
            scopes: ['read-only', 'write'],
            workspaceId: 'ws_1'
          };
        }
        return null;
      }
    },
    workspaces: { product: 'demo', syncOnLogin: false }
  });
}

let cachedAuth;
export default {
  async fetch(incoming, env, ctx) {
    const auth = cachedAuth || (cachedAuth = makeAuth(env));
    // Simulate Cloudflare edge TLS termination so request.url matches APP_ORIGIN inside workerd.
    const inUrl = new URL(incoming.url);
    const request = new Request(APP_ORIGIN + inUrl.pathname + inUrl.search, incoming);
    try {
      const handled = await auth.handleRequest(request, ctx);
      if (handled) return handled;
      const url = new URL(request.url);
      if (url.pathname === '/api/me') {
        const session = await auth.requireSession(request);
        return Response.json({ sub: session.sub, email: session.email });
      }
      if (url.pathname === '/api/mutate' && request.method === 'POST') {
        const session = await auth.requireSession(request);
        return Response.json({ mutatedBy: session.sub });
      }
      if (url.pathname === '/api/sync' && request.method === 'POST') {
        const res = await auth.syncMembershipsForUser('u_workerd');
        return Response.json({ workspaces: res.workspaces });
      }
      if (url.pathname === '/w/ws_1/mcp') {
        const required = url.searchParams.get('scope') || 'read-only';
        const mcp = await auth.authenticateMcp(request, { requiredScopes: required });
        return Response.json({ sub: mcp.sub, role: mcp.role, scopes: [...mcp.effectiveScopes], dpopJti: mcp.dpopJti });
      }
      return new Response('not found', { status: 404 });
    } catch (error) {
      if (error instanceof WorkerAuthError) return auth.mcpErrorResponse(error);
      return Response.json({ error: 'internal', message: String(error?.message || error) }, { status: 500 });
    }
  }
};
`;
    await writeFile(join(dir, 'entry.mjs'), entrySrc);

    // Pick a free ephemeral port for workerd
    const probe = createServer();
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const workerPort = probe.address().port;
    await new Promise(r => probe.close(r));

    const capnp = `
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "issuer", external = ( address = "127.0.0.1:${issuerPort}", http = () ))
  ],
  sockets = [ ( name = "http", address = "127.0.0.1:${workerPort}", http = (), service = "main" ) ]
);
const mainWorker :Workerd.Worker = (
  modules = [
    (name = "entry.mjs", esModule = embed "entry.mjs"),
    (name = "imprim-client.mjs", esModule = embed "imprim-client.mjs"),
    (name = "imprim-worker.mjs", esModule = embed "imprim-worker.mjs")
  ],
  bindings = [
    (name = "ISSUER_SVC", service = "issuer")
  ],
  compatibilityDate = "2026-01-01"
);
`;
    await writeFile(join(dir, 'config.capnp'), capnp);

    const proc = spawn(workerd, ['serve', '--experimental', join(dir, 'config.capnp')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
    t.after(() => proc.kill('SIGKILL'));

    const base = `http://127.0.0.1:${workerPort}`;
    // Wait for workerd HTTP socket to listen
    let ready = false;
    for (let i = 0; i < 40; i++) {
        try {
            const r = await fetch(`${base}/.well-known/oauth-protected-resource/w/ws_1/mcp`);
            if (r.status === 200) { ready = true; break; }
        } catch {}
        await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, `workerd failed to start: ${stderr}`);

    // 1. Protected-resource metadata inside workerd (with 0.2.0 CORS + no-store)
    const metaResp = await fetch(`${base}/.well-known/oauth-protected-resource/w/ws_1/mcp`);
    assert.equal(metaResp.headers.get('access-control-allow-origin'), '*');
    assert.equal(metaResp.headers.get('cache-control'), 'no-store');
    const meta = await metaResp.json();
    assert.equal(meta.resource, resourceUrl);
    assert.deepEqual(meta.authorization_servers, [issuerOrigin]);

    // 2. Login -> Callback -> Session + CSRF inside workerd
    const loginRes = await fetch(`${base}/auth/login?next=/ok`, { redirect: 'manual' });
    assert.equal(loginRes.status, 303);
    const authorizeUrl = new URL(loginRes.headers.get('location'));
    lastNonce = authorizeUrl.searchParams.get('nonce');
    const state = authorizeUrl.searchParams.get('state');
    const loginCookie = loginRes.headers.getSetCookie()[0].split(';')[0];

    const cbRes = await fetch(`${base}/auth/callback?code=c1&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(issuerOrigin)}`, {
        redirect: 'manual',
        headers: { cookie: loginCookie }
    });
    assert.equal(cbRes.status, 303);
    assert.equal(cbRes.headers.get('location'), '/ok');
    const cbCookies = cbRes.headers.getSetCookie();
    const sessCookie = cbCookies.find(c => c.startsWith('__Host-app_session=')).split(';')[0];
    const csrfCookie = cbCookies.find(c => c.startsWith('__Host-app_csrf=')).split(';')[0];
    const csrfVal = decodeURIComponent(csrfCookie.split('=')[1]);

    const meRes = await fetch(`${base}/api/me`, { headers: { cookie: `${sessCookie}; ${csrfCookie}` } });
    assert.equal(meRes.status, 200);
    assert.deepEqual(await meRes.json(), { sub: 'u_workerd', email: 'workerd@example.com' });

    // Duplicate session cookie smuggling rejected inside real workerd (400 duplicate_cookie)
    const dupCookieRes = await fetch(`${base}/api/me`, { headers: { cookie: `__Host-app_session=evil; ${sessCookie}; ${csrfCookie}` } });
    assert.equal(dupCookieRes.status, 400);

    // Mutation without CSRF -> 403; with CSRF + Origin -> 200
    assert.equal((await fetch(`${base}/api/mutate`, { method: 'POST', headers: { cookie: `${sessCookie}; ${csrfCookie}`, origin: appOrigin } })).status, 403);
    const mutRes = await fetch(`${base}/api/mutate`, {
        method: 'POST',
        headers: { cookie: `${sessCookie}; ${csrfCookie}`, origin: appOrigin, 'x-csrf-token': csrfVal }
    });
    assert.equal(mutRes.status, 200);
    assert.deepEqual(await mutRes.json(), { mutatedBy: 'u_workerd' });

    // 3. Sync shared workspace inside workerd, then test MCP ES256 Bearer + role ∩ scope
    const syncRes = await fetch(`${base}/api/sync`, { method: 'POST' });
    assert.equal(syncRes.status, 200);
    assert.equal((await syncRes.json()).workspaces[0].role, 'viewer');

    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = await signJwt(
        { alg: 'ES256', typ: 'at+jwt', kid },
        { iss: issuerOrigin, aud: resourceUrl, sub: 'u_workerd', client_id: 'agent-1', grant_id: 'g_wd_1', scope: 'read-only write', workspace_id: 'ws_1', jti: 'at-1', iat: nowSec, exp: nowSec + 60 }
    );
    const mcpRead = await fetch(`${base}/w/ws_1/mcp?scope=read-only`, { headers: { authorization: `Bearer ${accessToken}` } });
    assert.equal(mcpRead.status, 200);
    assert.deepEqual(await mcpRead.json(), { sub: 'u_workerd', role: 'viewer', scopes: ['read-only'], dpopJti: null });

    // Viewer role cannot exercise `write` scope even though JWT includes it!
    const mcpWrite = await fetch(`${base}/w/ws_1/mcp?scope=write`, { headers: { authorization: `Bearer ${accessToken}` } });
    assert.equal(mcpWrite.status, 403);
    assert.match(mcpWrite.headers.get('www-authenticate'), /insufficient_scope/);

    // 3b. DPoP-bound MCP access token + replay rejection inside real workerd!
    const dpopPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const dpopPub = await crypto.subtle.exportKey('jwk', dpopPair.publicKey);
    const dpopJwk = { crv: dpopPub.crv, kty: dpopPub.kty, x: dpopPub.x, y: dpopPub.y };
    const jkt = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(dpopJwk))));
    const boundAccessToken = await signJwt(
        { alg: 'ES256', typ: 'at+jwt', kid },
        { iss: issuerOrigin, aud: resourceUrl, sub: 'u_workerd', client_id: 'agent-1', grant_id: 'g_wd_2', scope: 'read-only', workspace_id: 'ws_1', cnf: { jkt }, jti: 'at-dpop-1', iat: nowSec, exp: nowSec + 60 }
    );
    const ath = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(boundAccessToken)));
    const dpopHeader = { typ: 'dpop+jwt', alg: 'ES256', jwk: dpopJwk };
    const dpopPayload = { jti: 'wd-dpop-jti-1', htm: 'GET', htu: resourceUrl, iat: nowSec, ath };
    const dpopInput = `${b64u(JSON.stringify(dpopHeader))}.${b64u(JSON.stringify(dpopPayload))}`;
    const dpopSig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, dpopPair.privateKey, new TextEncoder().encode(dpopInput));
    const dpopProof = `${dpopInput}.${b64u(dpopSig)}`;

    const mcpDpopOk = await fetch(`${base}/w/ws_1/mcp?scope=read-only`, {
        headers: { authorization: `DPoP ${boundAccessToken}`, dpop: dpopProof }
    });
    assert.equal(mcpDpopOk.status, 200);
    assert.equal((await mcpDpopOk.json()).dpopJti, 'wd-dpop-jti-1');

    // Replaying the exact same DPoP proof inside workerd MUST fail with 401!
    const mcpDpopReplay = await fetch(`${base}/w/ws_1/mcp?scope=read-only`, {
        headers: { authorization: `DPoP ${boundAccessToken}`, dpop: dpopProof }
    });
    assert.equal(mcpDpopReplay.status, 401);

    // 4. Back-channel logout inside workerd terminates session immediately
    const logoutJwt = await signJwt(
        { alg: 'ES256', typ: 'logout+jwt', kid },
        { iss: issuerOrigin, aud: 'app-1', sub: 'u_workerd', sid: 'sid_wd_1', jti: 'lo-wd-1', iat: nowSec, exp: nowSec + 60, events: { 'http://schemas.openid.net/event/backchannel-logout': {} } }
    );
    const bcRes = await fetch(`${base}/auth/imprim/backchannel`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ logout_token: logoutJwt }).toString()
    });
    assert.equal(bcRes.status, 204);
    assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: `${sessCookie}; ${csrfCookie}` } })).status, 401);

    // 5. JSON logout inside workerd (Accept: application/json) returns 200 { ok: true, logoutUrl } + clearing Set-Cookie
    const jsonOutRes = await fetch(`${base}/auth/logout`, {
        method: 'POST',
        headers: { accept: 'application/json', origin: appOrigin }
    });
    assert.equal(jsonOutRes.status, 200);
    const jsonOut = await jsonOutRes.json();
    assert.equal(jsonOut.ok, true);
    assert.match(jsonOut.logoutUrl, /^https:\/\/id\.workerd\.test\/logout/);
});
