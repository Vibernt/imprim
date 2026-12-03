import { brandingFor } from '../branding/tokens.mjs';
import { t, tHtml } from '../i18n/index.mjs';
import { page } from './layout.mjs';
import { accountLine, breakableText, button, escapeHtml, heading, hidden } from './ui.mjs';

export async function workspaceAccessPage(env, { row, client }, email, csrf, workspaces) {
    const brand = await brandingFor(env, client), app = brand.name;
    const title = t(env, 'Not in your workspace yet');
    const rows = workspaces.slice(0, 5).map(({ name, role }) => {
        const manages = role === 'owner' || role === 'admin';
        const desc = manages
            ? tHtml(env, 'Contact {app} to add it to {workspace}.', {
                app: brand.support_url ? { html: `<a class="fd-link" href="${escapeHtml(brand.support_url)}">${escapeHtml(app)}</a>` } : app,
                workspace: name
            })
            : tHtml(env, 'Ask an owner or admin of {workspace} to add {app}.', { workspace: name, app });
        return { title: name, desc };
    });
    return page(title, heading(title, workspaces.length === 1
        ? t(env, '{app} isn’t in {workspace} yet.', { app, workspace: workspaces[0].name })
        : t(env, '{app} isn’t in these workspaces yet.', { app })) + accountLine(env, email, { id: row.id, csrf }) +
        (rows.length === 1 ? `<p class="fd-body im-auth-copy">${rows[0].desc}</p>`
            : `<div class="fd-stack im-auth-copy" data-gap="3">${rows.map(row => `<section class="fd-stack" data-gap="1"><h2 class="fd-label">${breakableText(row.title)}</h2><p class="fd-muted">${row.desc}</p></section>`).join('')}</div>`) +
        `<form method="post" action="/workspace-access">${hidden('request_id', row.id)}${hidden('csrf', csrf)}
        ${button(t(env, 'Back to {app}', { app }), { variant: 'primary', size: 'lg', block: true, truncate: true })}</form>`,
        { client, formTargets: [row.redirect_uri] });
}
