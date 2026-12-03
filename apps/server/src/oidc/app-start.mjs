// The app owns its initial login URL and must register a callback on that origin.
export function appStartAddress(configured, redirectUris) {
    if (typeof configured !== 'string' || !/^https:\/\/[^/]/i.test(configured) || /[\s\\\x00-\x1f\x7f]/.test(configured)) return null;
    const url = URL.parse(configured);
    return url && !url.username && !url.password && redirectUris.some(uri => URL.parse(uri)?.origin === url.origin) ? url : null;
}

export function pointsToIssuerLogin(issuer, url) {
    const pathname = url.pathname.replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
    return url.origin === issuer && /^\/(?:admin\/)?login\/*$/.test(pathname);
}

export function appStartUrl(env, client) {
    const url = appStartAddress(client.initiate_login_uri, JSON.parse(client.redirect_uris));
    return url && !pointsToIssuerLogin(env.ISSUER, url) ? url : null;
}

export function authorizationFormTargets(env, { row, client }) {
    const start = row.email_link_move_id && appStartUrl(env, client);
    return start ? [row.redirect_uri, start.href] : [row.redirect_uri];
}
