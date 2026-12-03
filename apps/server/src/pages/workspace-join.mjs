import { brandingFor } from '../branding/tokens.mjs';
import { t } from '../i18n/index.mjs';
import { authorizationFormTargets } from '../oidc/app-start.mjs';
import { page } from './layout.mjs';
import { accountLine, button, escapeHtml, heading, hidden, radio } from './ui.mjs';

export async function workspaceJoinPage(env, { client, row }, email, csrf, workspaces) {
    const app = (await brandingFor(env, client)).name;
    const title = t(env, 'Choose a workspace');
    const label = t(env, 'Workspace');
    const single = workspaces.length === 1 ? workspaces[0] : null;
    const description = single ? t(env, '{app} will use {workspace}. Its members will be able to sign in.', { app, workspace: single.name })
        : workspaces.length ? t(env, '{app} will use it, and its members will be able to sign in.', { app }) : '';
    const usedBy = ({ appNames }) => appNames.length ? t(env, 'Used by {apps}', { apps: appNames.join(', ') }) : '';
    const choices = single
        ? hidden('workspace_id', single.workspace_id)
        : workspaces.length ? `<div class="fd-stack" data-gap="3" role="radiogroup" aria-label="${escapeHtml(label)}">${workspaces.map(item =>
            radio('workspace_id', item.name, { value: item.workspace_id, required: true, description: usedBy(item) })).join('')}</div>`
        : `<p class="fd-muted">${escapeHtml(t(env, 'No workspaces are available. Go back to the app to start again.'))}</p>`;
    const singleNote = single && usedBy(single) ? `<p class="fd-muted">${escapeHtml(usedBy(single))}</p>` : '';
    const available = workspaces.length > 0;
    const decline = button(available ? t(env, 'Not now') : t(env, 'Back to {app}', { app }),
        { name: 'action', value: 'decline', variant: available ? 'secondary' : 'primary', size: 'lg', block: true, truncate: true, formnovalidate: true });
    const join = available ? button(single ? t(env, 'Connect {workspace}', { workspace: single.name }) : t(env, 'Connect workspace'),
        { name: 'action', value: 'join', variant: 'primary', size: 'lg', block: true, truncate: true }) : '';
    return page(title, heading(title, description) + accountLine(env, email, { id: row.id, csrf }) +
        `<form class="fd-stack" data-gap="4" method="post" action="/workspace-join">
${hidden('request_id', row.id)}${hidden('csrf', csrf)}${choices}${singleNote}
${join}${decline}</form>`, { client, formTargets: authorizationFormTargets(env, { row, client }) });
}
