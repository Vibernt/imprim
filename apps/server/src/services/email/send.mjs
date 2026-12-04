// Sending one email: its locale, brand, both parts and the inline logo. Callers pick the kind (messages.mjs) and the
// values; callers supply issuer links or validated app URLs.
import { localeOf, brandCopyIn, htmlLang } from '../../i18n/index.mjs';
import { isAdmin } from '../admission.mjs';
import { appInitial } from '../../branding/app-identity.mjs';
import { EMAILS } from './messages.mjs';
import { resolveBranding } from '../../branding/tokens.mjs';
import { resolveLook } from '../../branding/look.mjs';
import { realmId } from '../../realms/realm.mjs';
import { subjectOf, renderText, renderHtml, footerLines, oneLine } from './render.mjs';
// PNG and JPEG show in every client that shows images; SVG and WebP do not (Gmail, Outlook), so those brands get dots.
const INLINE = ['image/png', 'image/jpeg'];
export const base64 = bytes => { let text = ''; for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(text); };
// The logo goes to the send_email binding as bytes. Given a base64 string, Cloudflare Email Sending writes the part as
// quoted-printable with no data (seen live), so every client shows a broken image; bytes arrive as a base64 part.
async function inlineLogo(env, id, contentId) {
    if (!id) return null;
    const row = await env.DB.prepare('SELECT content_type,data FROM brand_assets WHERE realm_id=? AND id=?').bind(realmId(env), id).first();
    if (!row || !INLINE.includes(row.content_type)) return null;
    const bytes = new Uint8Array(row.data instanceof Uint8Array ? row.data : Array.isArray(row.data) ? row.data : new Uint8Array(row.data));
    return { content: bytes, filename: `${contentId}.${row.content_type === 'image/png' ? 'png' : 'jpg'}`, type: row.content_type, disposition: 'inline', contentId };
}
// kind: a key of EMAILS. branding: the brand the email wears (an app's resolved branding, or the realm's by default).
// locale: the recipient's language (the request's by default). vars: the message's values; links: its *_url values.
export async function composeEmail(env, { kind, to, vars = {}, links = {}, branding = resolveBranding(env.REALM?.branding || {}, {}), locale = localeOf(env), anyBrowser = false, app = false }) {
    const name = branding.name || env.REALM.display_name;
    // {name} is the brand's unless the message names something else (a passkey, an authenticator).
    const values = { name, ...Object.fromEntries(Object.entries(vars).filter(([, value]) => value !== undefined && value !== null)) };
    const loginPath = EMAILS[kind].security && await isAdmin(env, to) ? '/admin/login' : '/login';
    const all = { login_url: `${env.ISSUER}${loginPath}`, account_url: `${env.ISSUER}/account`, ...links };
    const footer = footerLines(locale, branding, brandCopyIn(locale, branding, 'footer'));
    const theme = resolveLook(branding.look).theme;
    let light = null, dark = null;
    if (theme === 'dark') {
        dark = await inlineLogo(env, branding.logo_dark, 'logo-dark');
    } else if (theme === 'light') {
        light = await inlineLogo(env, branding.logo_light, 'logo-light');
    } else {
        light = await inlineLogo(env, branding.logo_light, 'logo-light');
        dark = light ? await inlineLogo(env, branding.logo_dark, 'logo-dark') : null;
    }
    const mark = (light || dark) ? null : await inlineLogo(env, branding.mark, 'brand-mark');
    const logos = { mark: mark?.contentId, light: light?.contentId, dark: dark?.contentId };
    const fromAddress = oneLine(env.EMAIL_FROM).trim();
    const fromName = env.EMAIL_FROM_NAME ? oneLine(env.EMAIL_FROM_NAME).trim() : '';
    const replyTo = env.EMAIL_REPLY_TO ? oneLine(env.EMAIL_REPLY_TO).trim() : '';
    const approval = kind === 'signup_link' && env.REALM?.signup === 'approval';
    const mail = { from: fromName ? { email: fromAddress, name: fromName } : fromAddress, ...(replyTo ? { replyTo } : {}),
        to, subject: subjectOf(kind, locale, { realmName: env.REALM.display_name, vars: values }),
        text: renderText(kind, locale, { vars: values, links: all, footer, anyBrowser, approval }),
        html: renderHtml(kind, locale, { vars: values, links: all, branding, name, initial: app ? appInitial(env, name) : name, logos, footer, lang: htmlLang(locale, branding.locale), anyBrowser, approval }) };
    const attachments = [light, dark, mark].filter(Boolean);
    return attachments.length ? { ...mail, attachments } : mail;
}
export const sendEmail = async (env, options) => env.EMAIL.send(await composeEmail(env, options));
