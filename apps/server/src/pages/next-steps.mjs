import { t } from '../i18n/index.mjs';
import { linkButton } from './ui.mjs';
import { appList, appSignIn, listedApps, yourApps } from './app-list.mjs';
export { MAX_LISTED_APPS } from './app-list.mjs';

export const signInAgainHref = id => `/login?request_id=${encodeURIComponent(id)}`;

export async function nextSteps(env, { retry, session, personalApps } = {}) {
    const primary = (label, href) => linkButton(label, href, { variant: 'primary', size: 'lg', block: true });
    if (retry) return primary(t(env, retry.label), retry.href);
    if (env.SIGN_IN?.id) return primary(t(env, 'Sign in again'), signInAgainHref(env.SIGN_IN.id));
    if (env.SIGN_IN?.app) {
        const app = await appSignIn(env, env.SIGN_IN.app);
        return app ? primary(t(env, 'Sign in to {name}', { name: app.name }), app.href) : '';
    }
    return session ? appList(env, personalApps ?? await yourApps(env, session.user_id), true)
        : appList(env, await listedApps(env));
}
