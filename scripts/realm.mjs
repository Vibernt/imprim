#!/usr/bin/env node
// Generates reviewable SQL for a realm and its first admins. It never connects to a database.
// Usage: node scripts/realm.mjs realm.json > realm.sql
//   { "id": "acme", "issuer": "https://id.example.com", "display_name": "Acme",
//     "config": { "email_links": "any_browser" }, "admins": [{ "email": "ops@example.com", "role": "realm" }],
//     "update": false }
// With "update": true, an existing realm's issuer, name and config are replaced (the id is the key).
import { readFile } from 'node:fs/promises';
import { validateRealmConfig } from '../apps/server/src/realms/realm.mjs';
import { normalizeEmail } from '../apps/server/src/services/admission.mjs';
import { operatorAudit, platformAppUserGuard, quote, realmIdShape, requireChange } from './operator-sql.mjs';
const usage = 'Usage: node scripts/realm.mjs realm.json [--allow-app-user] [--version <n>]';
const args = process.argv.slice(2);
let file, allowAppUser = false, versionText;
for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--allow-app-user') {
        if (allowAppUser) { console.error(usage); process.exit(2); }
        allowAppUser = true;
    } else if (arg === '--version') {
        if (versionText !== undefined || i + 1 >= args.length) { console.error(usage); process.exit(2); }
        versionText = args[++i];
    } else if (arg.startsWith('--') || file !== undefined) {
        console.error(usage); process.exit(2);
    } else {
        file = arg;
    }
}
if (!file) { console.error(usage); process.exit(2); }
let version = null;
if (versionText !== undefined) {
    const parsed = Number(versionText);
    if (!/^[0-9]+$/.test(versionText) || !Number.isSafeInteger(parsed)) { console.error(usage); process.exit(2); }
    version = parsed;
}
const input = JSON.parse(await readFile(file, 'utf8'));
const fail = message => { console.error(message); process.exit(1); };
if (version !== null && !input.update) fail('--version can only be used when "update": true.');
if (!realmIdShape(input.id)) fail('id: 1-40 lowercase letters, digits or hyphens.');
let issuer;
try { issuer = new URL(input.issuer); } catch { fail('issuer must be an https origin.'); }
if (issuer.protocol !== 'https:' || issuer.origin !== input.issuer) fail('issuer must be a canonical https origin, without a path or trailing slash.');
if (typeof input.display_name !== 'string' || !input.display_name.trim() || input.display_name.length > 100 ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(input.display_name))
    fail('display_name: 1-100 printable characters without control characters or newlines.');
const settings = input.config === undefined ? {} : input.config;
try { validateRealmConfig(settings); } catch (error) { fail(error.message); }
const admins = input.admins ?? [];
if (!Array.isArray(admins) || admins.some(admin => !['platform', 'realm'].includes(admin?.role)))
    fail('admins: a list of { email, role: "platform" | "realm" }.');
let emails;
try { emails = admins.map(admin => normalizeEmail(admin.email)); } catch { fail('admins: a valid email is required for each entry.'); }
const now = Date.now(), config = JSON.stringify(settings), realm = quote(input.id);
const lines = [`-- Realm ${input.id} (${input.issuer}). Review before applying: wrangler d1 execute <db> --remote --file realm.sql`];
if (input.update) {
    const versionClause = version !== null ? ` AND version=${version}` : '';
    lines.push(`UPDATE realms SET issuer=${quote(input.issuer)}, display_name=${quote(input.display_name)}, config=${quote(config)}, version=version+1 WHERE id=${realm}${versionClause};`);
    lines.push(requireChange);
} else {
    lines.push(`INSERT INTO realms(id, issuer, display_name, config, created) VALUES(${realm}, ${quote(input.issuer)}, ${quote(input.display_name)}, ${quote(config)}, ${now});`);
}
lines.push(operatorAudit(realm, input.update ? 'admin_realm_update' : 'admin_realm_create', realm, { fields: ['issuer', 'display_name', 'config'] }));
for (const [index, admin] of admins.entries()) {
    const email = quote(emails[index]);
    if (admin.role === 'platform') lines.push(...platformAppUserGuard(realm, email, allowAppUser));
    lines.push(`INSERT INTO admins(realm_id, email, role, created, created_by) VALUES(${realm}, ${email}, ${quote(admin.role)}, ${now}, 'scripts/realm.mjs') ON CONFLICT(realm_id, email) DO UPDATE SET role=excluded.role;`);
}
console.log(lines.join('\n'));
