import { t } from '../i18n/index.mjs';
import { appList, listedApps } from './app-list.mjs';
import { personMessage } from './person-messages.mjs';
import { page } from './layout.mjs';
import { cardNote, escapeHtml as e, heading } from './ui.mjs';

export async function realmEntry(env, { notFound = false, cookies = [] } = {}) {
    const apps = await listedApps(env);
    const missing = personMessage(env, 'missing');
    const title = notFound ? missing.title : apps.length ? t(env, 'Choose an app') : t(env, 'Sign in from your app');
    const description = notFound && apps.length ? missing.text
        : apps.length ? '' : t(env, 'Open the app you use and sign in from there.');
    return page(title, heading(title, description) + appList(env, apps) +
        cardNote(`${e(t(env, 'Administrator?'))} <a class="fd-link" href="/admin/login">${e(t(env, 'Open the console'))}</a>`),
    { status: notFound ? 404 : 200, cookies });
}
