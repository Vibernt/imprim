import { brandingFor } from '../branding/tokens.mjs';
import { t, tHtml } from '../i18n/index.mjs';
import { adminLoginHref } from './console-layout.mjs';
import { appSignIn, appList, listedApps, yourApps } from './app-list.mjs';
import { page, withBrand } from './layout.mjs';
import { signInAgainHref } from './next-steps.mjs';
import { personMessage, refusalReason } from './person-messages.mjs';
import { escapeHtml, heading, linkButton } from './ui.mjs';

const primary = (label, href) => linkButton(label, href, { variant: 'primary', size: 'lg', block: true });
const providerName = env => {
    const method = env.SIGN_IN_ATTEMPT?.method;
    return { google: 'Google', github: 'GitHub' }[method] || env.PROVIDERS?.[method]?.name || t(env, 'your sign-in service');
};

export function servicePage(env, status, href = '/login') {
    const copy = personMessage(env, 'service');
    return withBrand(page(copy.title, heading(copy.title, copy.text) + primary(copy.action, href), { status }),
        env, { localOnly: true });
}

export async function refusalDetails(env, reason, error = {}) {
    const client = env.SIGN_IN?.client;
    const appEntry = !client && env.SIGN_IN?.app ? await appSignIn(env, env.SIGN_IN.app) : null;
    const brand = client ? await brandingFor(env, client) : env.REALM?.branding;
    const app = (client && brand?.name) || error.vars?.app || appEntry?.name || t(env, 'your app');
    const supportUrl = brand?.support_url || (brand?.support_email && `mailto:${brand.support_email}`);
    const vars = { ...error.vars, app, provider: providerName(env), realm: env.REALM?.display_name,
        email: error.signInEmail || error.vars?.email, support: app };
    const key = reason === 'expired' && !env.SIGN_IN?.app ? 'expired_no_app' : reason;
    return { copy: personMessage(env, key, vars), appEntry, supportUrl, app };
}

export async function browserProblem(env, error, path, retryHref) {
    const reason = refusalReason(env, error, path);
    if (reason === 'service') return { reason, ...personMessage(env, reason), href: retryHref };
    const { copy, appEntry } = await refusalDetails(env, reason, error);
    const href = env.CONSOLE_SIGN_IN ? adminLoginHref(env.CONSOLE_NEXT) : ['other_browser', 'expired', 'workspace'].includes(reason)
        ? (appEntry ?? (env.SIGN_IN?.app && await appSignIn(env, env.SIGN_IN.app)))?.href || '/login'
        : retryHref;
    return { reason, ...copy, href };
}

export async function refusalPage(env, error, path, { session, personalApps, retryHref = '/login', cookies } = {}) {
    const reason = refusalReason(env, error, path);
    if (reason === 'service') return servicePage(env, error.status, retryHref);
    const { copy, appEntry, supportUrl, app } = await refusalDetails(env, reason, error);
    const restart = ['other_browser', 'expired', 'workspace', 'workspace_membership'].includes(reason);
    const listApps = (['app_request', 'missing'].includes(reason) || reason === 'signed_out' && !env.SIGN_IN?.app) || restart && !env.SIGN_IN?.app;
    const entry = restart && (appEntry ?? (env.SIGN_IN?.app && await appSignIn(env, env.SIGN_IN.app)));
    const list = listApps && appList(env, session ? personalApps ?? await yourApps(env, session.user_id) : await listedApps(env), Boolean(session));
    const href = listApps ? '/login' : restart ? entry?.href || '/login'
        : reason === 'mfa_setup' || reason === 'setup_expired' ? '/account/mfa'
            : reason === 'mfa_recent' ? '/mfa?next=%2Faccount%2Fmfa' : retryHref;
    const action = list || primary(restart && !entry ? t(env, 'Choose an app') : copy.action || t(env, 'Try again'), href);
    const title = copy.title || t(env, 'That didn’t work');
    const description = reason === 'account_unavailable' && supportUrl ? '' : copy.text;
    const support = reason === 'account_unavailable' && supportUrl
        ? `<p class="fd-muted">${tHtml(env, 'Contact <0>{app}</0> for help.', { app },
            [text => `<a class="fd-link" href="${escapeHtml(supportUrl)}">${text}</a>`])}</p>` : '';
    return page(title, heading(title, description) + support + action,
        { status: error.status, cookies, client: env.SIGN_IN?.app ? { id: env.SIGN_IN.app } : null });
}

export const retryFor = env => env.CONSOLE_SIGN_IN ? adminLoginHref(env.CONSOLE_NEXT) : env.SIGN_IN?.id ? signInAgainHref(env.SIGN_IN.id) : '/login';
