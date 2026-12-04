import test from 'node:test';
import assert from 'node:assert/strict';
import { issueSession } from '../../server/src/auth/session.mjs';
import { seedAccountWorkspace, seedAccountWorkspaceMember } from '../../../tests/support/account-workspaces.mjs';

const zone = 'UTC';
const at = Date.UTC(2026, 2, 15, 14, 30);
const later = Date.now() + 86400000;

const locales = [
    {
        code: 'es',
        security: { title: 'Seguridad', status: 'El segundo paso está activo.', sections: ['Segundo paso', 'Apps de autenticación', 'Llaves de acceso', 'Códigos de recuperación', 'Contraseña'] },
        sessions: { title: 'Sesiones', sections: ['Sesiones iniciadas', 'Apps', 'Navegadores recordados'], country: 'Francia', currentCountry: 'Alemania' },
        agents: { title: 'Agentes', active: 'Conexiones activas', ended: 'Conexiones finalizadas (1)', country: 'Francia' },
        workspaces: { title: 'Espacios de trabajo', kind: 'Equipo', role: 'Propietario', sections: ['Miembros', 'Invitar a alguien', 'Invitaciones pendientes', 'Productos', 'Zona de riesgo'] },
    },
    {
        code: 'fr',
        security: { title: 'Sécurité', status: 'La deuxième étape est activée.', sections: ['Deuxième étape', 'Applications d’authentification', 'Clés d’accès', 'Codes de récupération', 'Mot de passe'] },
        sessions: { title: 'Sessions', sections: ['Sessions connectées', 'Applications', 'Navigateurs mémorisés'], country: 'France', currentCountry: 'Allemagne' },
        agents: { title: 'Agents', active: 'Connexions actives', ended: 'Connexions terminées (1)', country: 'France' },
        workspaces: { title: 'Espaces de travail', kind: 'Équipe', role: 'Propriétaire', sections: ['Membres', 'Inviter une personne', 'Invitations en attente', 'Produits', 'Zone de danger'] },
    },
    {
        code: 'de',
        security: { title: 'Sicherheit', status: 'Der zweite Schritt ist aktiv.', sections: ['Zweiter Schritt', 'Authenticator-Apps', 'Passkeys', 'Wiederherstellungscodes', 'Passwort'] },
        sessions: { title: 'Sitzungen', sections: ['Angemeldete Sitzungen', 'Apps', 'Gespeicherte Browser'], country: 'Frankreich', currentCountry: 'Deutschland' },
        agents: { title: 'Agents', active: 'Aktive Verbindungen', ended: 'Beendete Verbindungen (1)', country: 'Frankreich' },
        workspaces: { title: 'Arbeitsbereiche', kind: 'Team', role: 'Inhaber', sections: ['Mitglieder', 'Person einladen', 'Offene Einladungen', 'Produkte', 'Gefahrenbereich'] },
    },
    {
        code: 'pt-BR',
        security: { title: 'Segurança', status: 'A segunda etapa está ativa.', sections: ['Segunda etapa', 'Apps autenticadores', 'Chaves de acesso', 'Códigos de recuperação', 'Senha'] },
        sessions: { title: 'Sessões', sections: ['Sessões conectadas', 'Apps', 'Navegadores lembrados'], country: 'França', currentCountry: 'Alemanha' },
        agents: { title: 'Agentes', active: 'Conexões ativas', ended: 'Conexões encerradas (1)', country: 'França' },
        workspaces: { title: 'Espaços de trabalho', kind: 'Equipe', role: 'Proprietário', sections: ['Membros', 'Convidar alguém', 'Convites pendentes', 'Produtos', 'Zona de risco'] },
    },
];

async function fits(page, label) {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    assert.equal(await page.evaluate(() => innerWidth), 375, `${label} viewport is 375px`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${label} has no horizontal overflow`);
}

function formatDateTime(locale, ms) {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: zone }).format(ms);
}

function formatDate(locale, ms) {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: zone }).format(ms);
}

async function seed(server) {
    const db = server.env.DB.db;
    const user = db.prepare('SELECT * FROM users').get();
    db.exec(`UPDATE realms SET config=json_set(config,'$.workspaces','on');
        UPDATE clients SET workspaces='shared',product='notes',listed=1,branding='{"name":"Notes"}',
            initiate_login_uri='https://notes.example.com/sign-in',agent_scope_catalogue='{"read":"Read notes"}' WHERE id='app';`);
    db.prepare('INSERT INTO users(id,email,created) VALUES(?,?,?)').run('teammate', 'teammate@example.com', at);
    seedAccountWorkspace(db, 'ws-i18n', 'Editorial team', { owner: user.id, products: ['notes'] });
    seedAccountWorkspaceMember(db, 'ws-i18n', 'teammate', 'member', at);
    db.prepare('UPDATE workspace_members SET created=? WHERE workspace_id=?').run(at, 'ws-i18n');
    db.prepare(`INSERT INTO workspace_invitations(id,workspace_id,email,role,created,expires_at)
        VALUES('inv-i18n','ws-i18n','invitee@example.com','viewer',?,?)`).run(at, later);

    const current = db.prepare('SELECT sid FROM sessions WHERE user_id=?').get(user.id);
    db.prepare('UPDATE sessions SET location=?,last_seen=?,expires_at=? WHERE sid=?')
        .run('Berlin, DE', at, later, current.sid);
    const { session: other } = await issueSession(server.env, user, 'email');
    db.prepare('UPDATE sessions SET device=?,location=?,last_seen=?,expires_at=? WHERE sid=?')
        .run('Firefox on Mac', 'Paris, FR', at, later, other.sid);
    db.prepare("INSERT INTO app_sessions(client_id,user_id,sid,created) VALUES('app',?,?,?)").run(user.id, current.sid, at);
    db.prepare(`INSERT INTO trusted_devices(hash,user_id,client_id,name,created,last_used,expires_at)
        VALUES(?,?,'app','Work laptop',?,?,?)`).run('c'.repeat(64), user.id, at, at, later);

    db.prepare(`INSERT INTO mfa_factors(id,user_id,type,name,sealed_secret,confirmed,created,last_used)
        VALUES('totp-i18n',?,'totp','Work phone','sealed',1,?,?)`).run(user.id, at, at);
    db.prepare("INSERT INTO recovery_codes(user_id,hash,created) VALUES(?,'code-i18n',?)").run(user.id, at);

    db.prepare(`INSERT INTO agent_grants(id,client_id,client_name,registration_method,app_id,user_id,resource,scope,method,created,last_used,expires_at,approved_device,approved_location)
        VALUES(?,'https://agent.example.com/meta','Editorial agent','metadata_document','app',?,'https://app.example.com/w/team/mcp','read','email',?,?,?,'Firefox on Linux','Paris, FR')`)
        .run(crypto.randomUUID(), user.id, at, at, later);
    db.prepare(`INSERT INTO agent_grants(id,client_id,client_name,registration_method,app_id,user_id,resource,scope,method,created,last_used,expires_at,workspace_id)
        VALUES(?,'https://agent.example.com/meta','Ended agent','metadata_document','app',?,'https://app.example.com/mcp','read','email',?,?,?,'ws-i18n')`)
        .run(crypto.randomUUID(), user.id, at, at, at - 1);

    return user.id;
}

export function i18nSmoke(open) {
    test('phone Account Security, Sessions, Agents and Workspaces localize headings, dates and countries in es, fr, de and pt-BR', async t => {
        const { page, server } = await open(t, { width: 375, timezoneId: zone });
        const db = server.env.DB.db;
        const userId = await seed(server);

        for (const loc of locales) {
            db.prepare('UPDATE users SET locale=? WHERE id=?').run(loc.code, userId);
            const expectedDateTime = formatDateTime(loc.code, at);
            const expectedExpiry = formatDateTime(loc.code, later);
            const expectedDate = formatDate(loc.code, at);

            // Security
            await page.goto(`${server.origin}/account/security`);
            await page.locator(`html[lang="${loc.code}"]`).waitFor();
            await page.getByRole('heading', { level: 1, name: loc.security.title, exact: true }).waitFor();
            await page.getByText(loc.security.status, { exact: true }).waitFor();
            for (const section of loc.security.sections) {
                await page.getByRole('heading', { name: section, exact: true }).waitFor();
            }
            await page.locator('screen-security').getByText(expectedDateTime, { exact: false }).first().waitFor();
            await fits(page, `${loc.code} security`);

            // Sessions
            await page.goto(`${server.origin}/account/sessions`);
            await page.getByRole('heading', { level: 1, name: loc.sessions.title, exact: true }).waitFor();
            for (const section of loc.sessions.sections) {
                await page.getByRole('heading', { name: section, exact: true }).waitFor();
            }
            await page.locator('screen-sessions').getByText(`Paris, ${loc.sessions.country}`, { exact: true }).waitFor();
            await page.locator('screen-sessions').getByText(`Berlin, ${loc.sessions.currentCountry}`, { exact: true }).waitFor();
            await page.locator('screen-sessions').getByText(expectedExpiry, { exact: false }).first().waitFor();
            await fits(page, `${loc.code} sessions`);

            // Agents
            await page.goto(`${server.origin}/account/agents`);
            await page.getByRole('heading', { level: 1, name: loc.agents.title, exact: true }).waitFor();
            await page.getByRole('heading', { name: loc.agents.active, exact: true }).waitFor();
            await page.getByText(loc.agents.ended, { exact: true }).waitFor();
            const agentRow = page.locator('screen-agents .fd-list-row').filter({ hasText: 'Editorial agent' });
            await agentRow.locator('.fd-list-desc').getByText(`Paris, ${loc.agents.country}`, { exact: false }).waitFor();
            await agentRow.locator('.fd-list-desc').getByText(expectedDateTime, { exact: false }).waitFor();
            await fits(page, `${loc.code} agents`);

            // Workspaces list + detail
            await page.goto(`${server.origin}/account/workspaces`);
            await page.getByRole('heading', { level: 1, name: loc.workspaces.title, exact: true }).waitFor();
            const list = page.getByRole('table', { name: loc.workspaces.title, exact: true });
            const row = list.locator('tbody tr').filter({ hasText: 'Editorial team' });
            await row.getByText(loc.workspaces.kind, { exact: true }).waitFor();
            await row.getByText(loc.workspaces.role, { exact: true }).waitFor();
            await fits(page, `${loc.code} workspaces list`);

            await row.getByRole('link', { name: 'Editorial team', exact: true }).click();
            await page.getByRole('heading', { level: 1, name: 'Editorial team', exact: true }).waitFor();
            for (const section of loc.workspaces.sections) {
                await page.getByRole('heading', { name: section, exact: true }).waitFor();
            }
            await page.locator('screen-account-workspace').getByText(expectedDate, { exact: true }).first().waitFor();
            await fits(page, `${loc.code} workspace detail`);
        }
    });
}
