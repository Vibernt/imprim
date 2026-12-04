import { msg, useConsoleLocale } from '../i18n/index.mjs';
import { appName } from '../branding/app-identity.mjs';
import { randomToken, safeEqual, sha256 } from '../lib/crypto.mjs';
import { invariant } from '../lib/errors.mjs';
import { json, readBody, tokenShape } from '../lib/http.mjs';
import { getClient } from '../oidc/clients.mjs';
import { realmId } from '../realms/realm.mjs';
import { assertOrigin, BROWSER_COOKIE, cookies } from './session.mjs';

export const anyBrowserLinks = env => env.REALM.email_links === 'any_browser';
export const canMoveEmailRequest = (env, row) => anyBrowserLinks(env) && row &&
    row.agent_client_id === null && row.device_hash === null && row.email_link_move_id === null;

// Read current realm policy in the same statement as the browser move. A cached realm can never keep moves enabled.
const movable = `r.agent_client_id IS NULL AND r.device_hash IS NULL AND r.email_link_move_id IS NULL
    AND EXISTS (SELECT 1 FROM clients c JOIN realms realm ON realm.id=c.realm_id
        WHERE c.id=r.client_id AND c.realm_id=? AND realm.status='active' AND realm.issuer=?
        AND (json_type(realm.config,'$.email_links') IS NULL OR json_extract(realm.config,'$.email_links')='any_browser')
        AND r.redirect_uri IN (SELECT value FROM json_each(c.redirect_uris)))`;
const liveLink = 'hash=? AND realm_id=? AND expires_at>?';

async function proof(request, env) {
    assertOrigin(request, env);
    const body = await readBody(request), browser = cookies(request)[BROWSER_COOKIE];
    if (body.admin_console === true) {
        env.CONSOLE_SIGN_IN = true;
        useConsoleLocale(env);
    }
    invariant(tokenShape(body.token) && tokenShape(browser), 'invalid_grant', 'Invalid sign-in link.', 401, undefined, !tokenShape(body.token) ? 'link_incomplete' : 'cookies');
    const [hash, browserHash] = await Promise.all([sha256(body.token), sha256(browser)]);
    return { body, hash, browserHash, realm: realmId(env), now: Date.now() };
}

function requireLiveLink(row, browserBound) {
    invariant(row, 'invalid_grant', browserBound ? msg('Link is expired, used, or belongs to another browser.')
        : msg('This link has expired or was already used. Ask for a new one.'), 401, undefined, 'link_dead');
}

export async function claimMagicLink(request, env) {
    const { body, hash, browserHash, realm, now } = await proof(request, env);
    const browserResponse = body.browser_response, adminConsole = body.admin_console === true, next = body.next;
    if (!anyBrowserLinks(env)) {
        const row = await env.DB.prepare(`DELETE FROM magic_links WHERE ${liveLink} AND browser_hash=?
            AND (?=0 OR request_id IS NULL) RETURNING *`).bind(hash, realm, now, browserHash, Number(adminConsole)).first();
        requireLiveLink(row && await safeEqual(row.browser_hash, browserHash), true);
        return { row, browserResponse, moved: false, next };
    }

    // Only the unique move made by the update authorizes a foreign claim or invalidates outstanding OAuth states.
    // A competing confirmation cannot match either the original binding or that move marker.
    const move = randomToken();
    // Hosted pages rendered before the realm opted in lack the inspection step.
    const canMove = !adminConsole && (!browserResponse || body.inspected === true);
    const [updated, , claimed] = await env.DB.batch([
        env.DB.prepare(`UPDATE auth_requests AS r SET browser_hash=?,email_link_move_id=?
            WHERE id=(SELECT request_id FROM magic_links WHERE ${liveLink} AND browser_hash<>?) AND ?
            AND browser_hash=(SELECT browser_hash FROM magic_links WHERE hash=?) AND expires_at>? AND ${movable}`)
            .bind(browserHash, move, hash, realm, now, browserHash, Number(canMove), hash, now, realm, env.ISSUER),
        env.DB.prepare(`DELETE FROM oauth_states WHERE request_id=(SELECT r.id FROM auth_requests r
            WHERE r.id=(SELECT request_id FROM magic_links WHERE hash=?) AND r.email_link_move_id=?)`).bind(hash, move),
        env.DB.prepare(`DELETE FROM magic_links WHERE ${liveLink}
            AND (?=0 OR request_id IS NULL)
            AND (browser_hash=? AND (request_id IS NULL OR EXISTS (SELECT 1 FROM auth_requests r JOIN clients c ON c.id=r.client_id
                WHERE r.id=magic_links.request_id AND c.realm_id=magic_links.realm_id AND r.browser_hash=magic_links.browser_hash AND r.expires_at>?))
                OR EXISTS (SELECT 1 FROM auth_requests WHERE id=magic_links.request_id AND email_link_move_id=?))
            RETURNING *`).bind(hash, realm, now, Number(adminConsole), browserHash, now, move)
    ]);
    const row = claimed.results[0];
    requireLiveLink(row, adminConsole);
    return { row, browserResponse, moved: updated.meta.changes === 1, next };
}

export async function inspectMagic(request, env) {
    const { body, hash, browserHash, realm, now } = await proof(request, env);
    const row = await env.DB.prepare(`SELECT m.email,m.purpose,m.browser_hash,c.id AS client_id,c.branding
        FROM magic_links m LEFT JOIN auth_requests r ON r.id=m.request_id
        LEFT JOIN clients c ON c.id=r.client_id AND c.realm_id=m.realm_id
        WHERE m.hash=? AND m.realm_id=? AND m.expires_at>? AND (?=0 OR m.request_id IS NULL)
        AND (m.request_id IS NULL AND m.browser_hash=? OR
            c.id IS NOT NULL AND r.expires_at>? AND r.browser_hash=m.browser_hash
            AND (m.browser_hash=? OR (? AND ${movable})))`)
        .bind(hash, realm, now, Number(body.admin_console === true), browserHash, now, browserHash, Number(anyBrowserLinks(env)), realm, env.ISSUER).first();
    requireLiveLink(row, !anyBrowserLinks(env));
    const app = row.client_id ? await appName(env, { id: row.client_id, branding: row.branding }) : env.REALM.display_name;
    return json({ email: row.email, app, purpose: row.purpose, other_browser: row.browser_hash !== browserHash });
}

// Only display metadata for a foreign request. This lookup grants no capabilities and sets no request context.
export async function emailLinkBrand(env, id) {
    if (!anyBrowserLinks(env) || !tokenShape(id)) return null;
    const row = await env.DB.prepare(`SELECT r.client_id,r.ui_locales FROM auth_requests r
        WHERE r.id=? AND r.expires_at>? AND ${movable}`).bind(id, Date.now(), realmId(env), env.ISSUER).first();
    return row ? { client: await getClient(env, row.client_id), uiLocales: row.ui_locales } : null;
}
