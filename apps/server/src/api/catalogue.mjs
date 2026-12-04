import { catalogues } from '../i18n/index.mjs';
import webKeys from '../i18n/web-keys.mjs';
import { sha256 } from '../lib/crypto.mjs';
import { invariant } from '../lib/errors.mjs';

const prepared = new Map();
function pickWeb(catalogue) {
    const out = {};
    for (const id of webKeys) if (Object.hasOwn(catalogue, id)) out[id] = catalogue[id];
    return out;
}
export async function catalogueResponse(request, locale) {
    // A URL identifies the bytes independently of the visitor, allowing shared caches.
    // Only keys used by apps/web/src (web-keys.mjs, verified by scripts/i18n.mjs) are shipped.
    const catalogue = catalogues.get(locale);
    invariant(catalogue, 'not_found', 'Endpoint not found.', 404);
    if (!prepared.has(catalogue)) {
        const body = JSON.stringify(pickWeb(catalogue));
        prepared.set(catalogue, sha256(body).then(hash => ({ body, etag: `"${hash}"` })));
    }
    const { body, etag } = await prepared.get(catalogue);
    const headers = { etag, 'cache-control': 'public, max-age=3600' };
    const tags = request.headers.get('if-none-match')?.split(',').map(tag => tag.trim().replace(/^W\//, ''));
    if (tags?.includes(etag) || tags?.includes('*')) return new Response(null, { status: 304, headers });
    return new Response(body, { headers: { ...headers, 'content-type': 'application/json; charset=utf-8' } });
}
