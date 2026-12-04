// Realm branding, editable by realm admins (the rest of a realm's config, which names secrets, stays platform-only),
// asset upload, and a preview of the sign-in page as an app would show it.
import { invariant } from '../lib/errors.mjs';
import { validateBranding } from '../branding/tokens.mjs';
import { prepareAsset, storeStatement, assetExists } from '../branding/assets.mjs';
import { forgetRealms } from '../realms/realm.mjs';
import { signInPage } from '../pages/sign-in.mjs';
import { auditStatement, isAssertionError } from './auth.mjs';
const ASSET_FIELDS = ['logo_light', 'logo_dark', 'mark'];
export async function realmBranding(env) {
    const row = await env.DB.prepare('SELECT config,version FROM realms WHERE id=?').bind(env.REALM.id).first();
    return { branding: JSON.parse(row.config).branding || {}, version: row.version };
}
// A realm's branding is valid when its fields and look are, and its assets are that realm's.
export async function checkRealmBranding(env, realm, value) {
    const branding = validateBranding(value);
    for (const key of ASSET_FIELDS) if (branding[key]) invariant(await assetExists(env, branding[key], realm), 'branding', `branding.${key} is not an uploaded asset of this realm.`);
    return branding;
}
export const realmVersionGuard = (env, realm, version) => env.DB.prepare(`INSERT INTO admin_assertions(ok) SELECT CASE WHEN EXISTS(
    SELECT 1 FROM realms WHERE id=? AND version=?) THEN 1 ELSE 0 END`).bind(realm, version);
export async function saveRealmBranding(env, actor, input) {
    invariant(input && Number.isSafeInteger(input.version), 'invalid_request', 'branding and version are required.');
    const branding = await checkRealmBranding(env, env.REALM.id, input.branding);
    const row = await env.DB.prepare('SELECT config,version FROM realms WHERE id=?').bind(env.REALM.id).first();
    invariant(row.version === input.version, 'conflict', 'Branding changed; reload before editing.', 409);
    const config = { ...JSON.parse(row.config), branding };
    // The guard fails the whole batch, audit included, if another admin saved first.
    try {
        await env.DB.batch([realmVersionGuard(env, env.REALM.id, row.version),
            env.DB.prepare('UPDATE realms SET config=?,version=version+1 WHERE id=? AND version=?').bind(JSON.stringify(config), env.REALM.id, row.version),
            auditStatement(env, actor, 'admin_branding_update', env.REALM.id, { fields: Object.keys(branding) })]);
    } catch (error) {
        if (isAssertionError(error)) invariant(false, 'conflict', 'Branding changed; reload before editing.', 409);
        throw error;
    }
    forgetRealms(env);
    return { branding, version: row.version + 1 };
}
export async function uploadAsset(env, actor, input) {
    invariant(input && Object.keys(input).every(key => ['content_type', 'data'].includes(key)) && typeof input.content_type === 'string' && typeof input.data === 'string' && input.data.length <= 349528,
        'invalid_request', 'content_type and base64 data (at most 256 KiB) are required.');
    const asset = await prepareAsset(input.content_type, input.data);
    await env.DB.batch([storeStatement(env, asset), auditStatement(env, actor, 'admin_asset_upload', asset.id, { content_type: asset.contentType })]);
    return { id: asset.id, url: asset.url };
}
// The sign-in page an app's users would see, without a live authorization request (its buttons do nothing).
export async function preview(env, clientId) {
    const client = clientId ? await env.DB.prepare('SELECT * FROM clients WHERE id=? AND realm_id=?').bind(clientId, env.REALM.id).first() : null;
    const response = await signInPage(env, '', [], client);
    response.headers.set('x-robots-tag', 'noindex');
    return response;
}
