// Translation catalogue checks (docs/TRANSLATING.md). English is the source: every message id is English text in
// apps/server/src or apps/web/src. Server ids are written as t(env, '…'), tHtml(env, '…'), tPlural(env, n, '…', '…'), msg('…'), or as the message of an
// error a person can see (invariant(…, 'code', '…') and new AppError(status, 'code', '…') outside the modules below).
//
//   node scripts/i18n.mjs               check every shipped catalogue and web-keys.mjs; exit 1 on any problem
//   node scripts/i18n.mjs missing de    list the ids German lacks, as JSON, for a translator
//   node scripts/i18n.mjs ids           list every id, as JSON
//   node scripts/i18n.mjs sync-web-keys rewrite apps/server/src/i18n/web-keys.mjs from apps/web/src
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
const WEB = fileURLToPath(new URL('../apps/web/src/', import.meta.url));
const SRC = fileURLToPath(new URL('../apps/server/src/', import.meta.url));
const WEB_KEYS_PATH = fileURLToPath(new URL('../apps/server/src/i18n/web-keys.mjs', import.meta.url));
// Errors from these modules reach developers, operators or the admin console, never a person's page or script: they
// stay English (protocol error_description is ASCII by RFC 6749; the admin console is English).
export const ENGLISH_ONLY = [/^admin\//, /^machines\/(?!(?:account|approval(?:-write)?)\.mjs$)/, /^branding\//, /^realms\//, /^i18n\//,
    /^oidc\/(token|keys|jwt|discovery|backchannel|app-sessions|logout-hint)\.mjs$/,
    /^agents\/(token|registration|revocation|grants|client-auth|settings|lifecycle)\.mjs$/,
    /^services\/(invitations|outbox|outbox-destination|outbox-expiry|maintenance|retention|user-events|audit|notify)\.mjs$/,
    /^lib\/(crypto|cbor|qr)\.mjs$/,
    // The app workspace API stays English. The invitation email and hosted join step are translated.
    /^workspaces\/(?!(?:email|join|hosted-access)\.mjs$)/];
const STRING = String.raw`'((?:\\.|[^'\\])*)'`;
const unquote = text => text.replace(/\\(.)/g, '$1');
async function files(dir, base = '', extension = '.mjs') {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name === 'vendor') continue;
        if (entry.isDirectory()) out.push(...await files(`${dir}${entry.name}/`, `${base}${entry.name}/`, extension));
        else if (entry.name.endsWith(extension)) out.push(`${base}${entry.name}`);
    }
    return out;
}
// Every id in the source, with where it was found. `problems` lists ids that are not plain literals.
export async function extract(root = SRC) {
    const ids = new Map(), plurals = new Set(), problems = [];
    const add = (id, where) => { if (!ids.has(id)) ids.set(id, where); };
    for (const path of await files(root)) {
        const source = await readFile(root + path, 'utf8'), people = !ENGLISH_ONLY.some(rule => rule.test(path));
        const line = index => `${path}:${source.slice(0, index).split('\n').length}`;
        for (const m of source.matchAll(new RegExp(String.raw`\b(t|tHtml)\(\s*[\w.]+\s*,\s*` + STRING, 'g'))) add(unquote(m[2]), line(m.index));
        for (const m of source.matchAll(new RegExp(String.raw`\bmsg\(\s*` + STRING + String.raw`\s*\)`, 'g'))) add(unquote(m[1]), line(m.index));
        for (const m of source.matchAll(new RegExp(String.raw`\btPlural\(\s*[\w.]+\s*,\s*[^,]+,\s*` + STRING + String.raw`\s*,\s*` + STRING, 'g'))) {
            add(unquote(m[2]), line(m.index)); plurals.add(unquote(m[2]));
        }
        for (const m of source.matchAll(/\b(t|tHtml|tPlural|msg)\(\s*(?:[\w.]+\s*,\s*)?`/g)) problems.push(`${line(m.index)}: a template literal as a message id; use {placeholders}`);
        if (!people) continue;
        // invariant(condition, 'code', 'message' …) and new AppError(status, 'code', 'message' …).
        // The message is followed by `,` or `)`, so a list such as ['none', 'login', 'consent'] in the condition is not one.
        for (const m of source.matchAll(new RegExp(String.raw`(?:\binvariant\([\s\S]*?|\bnew AppError\(\s*\d+\s*),\s*'[a-z_]+'\s*,\s*(?:` + STRING + String.raw`(?=\s*[,)])|(\`))`, 'g'))) {
            if (m[2]) problems.push(`${line(m.index + m[0].length)}: a template literal as an error message; use {placeholders} and vars`);
            else add(unquote(m[1]), line(m.index + m[0].length));
        }
    }
    const webIds = new Map();
    if (root === SRC) {
        const addWeb = (id, where) => { add(id, where); if (!webIds.has(id)) webIds.set(id, where); };
        await scanWeb(addWeb, plurals, problems);
    }
    return { ids, plurals, problems, webIds };
}
// Every message id used by the Lit SPA in apps/web/src.
export async function extractWeb() {
    const ids = new Map(), plurals = new Set(), problems = [];
    const add = (id, where) => { if (!ids.has(id)) ids.set(id, where); };
    await scanWeb(add, plurals, problems);
    return { ids, plurals, problems };
}
// The Lit app calls t(id) and tPlural(count, one, other) without a request environment.
async function scanWeb(add, plurals, problems) {
    const literal = String.raw`('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")`;
    const idOf = value => unquote(value.slice(1, -1));
    for (const path of await files(WEB, '', '.ts')) {
        const source = await readFile(WEB + path, 'utf8');
        const line = index => `apps/web/src/${path}:${source.slice(0, index).split('\n').length}`;
        for (const match of source.matchAll(new RegExp(String.raw`\bt\(\s*` + literal, 'g'))) add(idOf(match[1]), line(match.index));
        const plural = new RegExp(String.raw`\btPlural\(\s*[^,]+,\s*` + literal + String.raw`\s*,\s*` + literal, 'g');
        for (const match of source.matchAll(plural)) {
            const id = idOf(match[2]);
            add(id, line(match.index));
            plurals.add(id);
        }
        for (const match of source.matchAll(/\b(?:t\(\s*|tPlural\(\s*[^,]+,\s*)`/g))
            problems.push(`${line(match.index)}: a template literal as a message id; use {placeholders}`);
    }
}
const placeholders = text => [...String(text).matchAll(/\{([a-z][a-z0-9_]*)\}/gi)].map(m => m[1]).sort().join(',');
const tags = text => [...String(text).matchAll(/<\/?(\d)>/g)].map(m => m[0]).sort().join(',');
// Problems with one catalogue against the extracted ids: missing, orphaned, wrong placeholders or tags, wrong plural forms.
export function checkCatalogue(locale, catalogue, { ids, plurals }) {
    const problems = [], categories = new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
    if (!Object.isFrozen(catalogue)) problems.push(`${locale}: the catalogue must be frozen`);
    for (const id of ids.keys()) if (!Object.hasOwn(catalogue, id)) problems.push(`${locale}: missing ${JSON.stringify(id)} (${ids.get(id)})`);
    for (const [id, value] of Object.entries(catalogue)) {
        if (!ids.has(id)) { problems.push(`${locale}: orphan ${JSON.stringify(id)}`); continue; }
        const forms = plurals.has(id) && value && typeof value === 'object' ? value : null;
        if (plurals.has(id) && !forms) { problems.push(`${locale}: ${JSON.stringify(id)} needs plural forms {${categories.join(', ')}}`); continue; }
        if (!forms && typeof value !== 'string') { problems.push(`${locale}: ${JSON.stringify(id)} must be a string`); continue; }
        if (forms) for (const name of Object.keys(forms)) if (!categories.includes(name)) problems.push(`${locale}: ${JSON.stringify(id)} has plural form ${name}, which ${locale} does not use`);
        if (forms && !Object.hasOwn(forms, 'other')) problems.push(`${locale}: ${JSON.stringify(id)} lacks the plural form other`);
        for (const text of forms ? Object.values(forms) : [value]) {
            if (typeof text !== 'string' || !text.trim()) { problems.push(`${locale}: ${JSON.stringify(id)} has an empty translation`); continue; }
            const want = plurals.has(id) ? placeholders(id).split(',').filter(name => name !== 'count').join(',') : placeholders(id);
            const have = plurals.has(id) ? placeholders(text).split(',').filter(name => name !== 'count').join(',') : placeholders(text);
            if (want !== have) problems.push(`${locale}: ${JSON.stringify(id)} has placeholders {${have}}, not {${want}}`);
            if (tags(id) !== tags(text)) problems.push(`${locale}: ${JSON.stringify(id)} must keep the tags ${tags(id) || '(none)'}`);
            if (/[<>]/.test(text.replace(/<\/?\d>/g, ''))) problems.push(`${locale}: ${JSON.stringify(id)} adds markup`);
        }
    }
    return problems;
}
// Verify that apps/server/src/i18n/web-keys.mjs matches the exact set of ids extracted from apps/web/src.
export function checkWebKeys(webKeys, webIds) {
    const problems = [];
    if (!Array.isArray(webKeys) || !Object.isFrozen(webKeys)) {
        problems.push('web-keys.mjs: must export a frozen array of SPA message ids (run `node scripts/i18n.mjs sync-web-keys`)');
        return problems;
    }
    const seen = new Set();
    for (const id of webKeys) {
        if (typeof id !== 'string') problems.push(`web-keys.mjs: non-string entry ${JSON.stringify(id)}`);
        else if (seen.has(id)) problems.push(`web-keys.mjs: duplicate ${JSON.stringify(id)}`);
        else seen.add(id);
    }
    for (const [id, where] of webIds) {
        if (!seen.has(id)) problems.push(`web-keys.mjs: missing ${JSON.stringify(id)} (${where}); run \`node scripts/i18n.mjs sync-web-keys\``);
    }
    for (const id of seen) {
        if (!webIds.has(id)) problems.push(`web-keys.mjs: orphan ${JSON.stringify(id)}; run \`node scripts/i18n.mjs sync-web-keys\``);
    }
    return problems;
}
export function formatWebKeysModule(ids) {
    const sorted = [...ids].sort();
    const lines = [
        '// Message ids used by the Lit account/admin app (apps/web/src).',
        '// Served by GET /v1/i18n/<locale>.json so server-only and email-only strings stay off the wire.',
        '// Generated by `node scripts/i18n.mjs sync-web-keys` and verified by `npm run check`.',
        'export default Object.freeze([',
        ...sorted.map((id, i) => `    ${JSON.stringify(id)}${i < sorted.length - 1 ? ',' : ''}`),
        ']);',
        ''
    ];
    return lines.join('\n');
}
export async function checkAll() {
    const extracted = await extract(), { catalogues } = await import(pathToFileURL(SRC + 'i18n/index.mjs'));
    const { default: webKeys } = await import(pathToFileURL(WEB_KEYS_PATH));
    const problems = [...extracted.problems, ...checkWebKeys(webKeys, extracted.webIds)];
    for (const [locale, catalogue] of catalogues) if (locale !== 'en') problems.push(...checkCatalogue(locale, catalogue, extracted));
    return { problems, count: extracted.ids.size, locales: [...catalogues.keys()], webCount: extracted.webIds.size };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const [command, locale] = process.argv.slice(2);
    if (command === 'sync-web-keys') {
        const { ids, problems } = await extractWeb();
        if (problems.length) {
            for (const problem of problems) console.error(problem);
            process.exit(1);
        }
        await writeFile(WEB_KEYS_PATH, formatWebKeysModule(ids.keys()), 'utf8');
        console.log(`Wrote ${ids.size} SPA message ids to apps/server/src/i18n/web-keys.mjs.`);
    } else if (command === 'ids' || command === 'missing') {
        const { ids, plurals } = await extract(), { catalogues } = await import(pathToFileURL(SRC + 'i18n/index.mjs'));
        const catalogue = command === 'missing' ? catalogues.get(locale) : {};
        if (!catalogue) { console.error(`Unknown locale ${locale}.`); process.exit(1); }
        const out = [...ids].filter(([id]) => !Object.hasOwn(catalogue, id)).map(([id, where]) => ({ id, where, ...(plurals.has(id) ? { plural: true } : {}) }));
        console.log(JSON.stringify(out, null, 1));
    } else {
        const { problems, count, locales, webCount } = await checkAll();
        for (const problem of problems.slice(0, 50)) console.error(problem);
        if (problems.length > 50) console.error(`… and ${problems.length - 50} more`);
        if (problems.length) process.exit(1);
        console.log(`Checked ${count} message ids (${webCount} SPA) in ${locales.join(', ')}.`);
    }
}
