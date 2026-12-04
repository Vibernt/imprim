import { randomToken, sha256 } from '../lib/crypto.mjs';
import { realmId } from '../realms/realm.mjs';
import { brandingFor } from '../branding/tokens.mjs';
import { sendEmail } from '../services/email/send.mjs';
import { adminLoginHref } from '../pages/console-layout.mjs';
import { canMoveEmailRequest } from './magic-link.mjs';

// The console's links look like the console: Imprim's own brand, never the realm's. {name} in the subject is the realm.
const consoleBrand = Object.freeze({ name: 'Imprim', look: { palette: 'graphite', type: 'geist', theme: 'dark' } });
const linkKinds = { sign_in: 'sign_in_link', password: 'password_link', signup: 'signup_link' };

export async function deliverMagicLink(env, pending, browserHash, {
    email, purpose, workspace_name = null, provider = null, provider_id = null, provider_login = null, next = null
}) {
    const token = randomToken(), hash = await sha256(token), realm = realmId(env), requestId = pending?.row.id;
    await env.DB.prepare(`INSERT INTO magic_links(hash,email,request_id,browser_hash,expires_at,realm_id,purpose,
        workspace_name,provider,provider_id,provider_login) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(hash, email, requestId ?? null, browserHash, Date.now() + 900000, realm, purpose,
            workspace_name, provider, provider_id, provider_login).run();
    // The request id brings back the app's sign-in page. The token stays in the fragment.
    const path = requestId ? `/login?request_id=${encodeURIComponent(requestId)}` : adminLoginHref(next);
    const link = `${env.ISSUER}${path}#token=${token}`;
    try {
        await sendEmail(env, { kind: pending ? linkKinds[purpose] : 'admin_sign_in_link', to: email,
            branding: pending ? await brandingFor(env, pending.client) : consoleBrand, vars: pending ? {} : { name: env.REALM.display_name },
            links: { link }, app: Boolean(pending), anyBrowser: canMoveEmailRequest(env, pending?.row) });
    } catch (error) {
        await env.DB.prepare('DELETE FROM magic_links WHERE hash=? AND realm_id=?').bind(hash, realm).run();
        throw error;
    }
}
