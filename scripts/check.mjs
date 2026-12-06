import { readdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
async function files(dir) {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (['node_modules', '.git', '.wrangler', '.fire-slim', '.check', 'dist'].includes(entry.name)) continue;
        const path = `${dir}/${entry.name}`;
        if (['./node_modules/fire-design', './apps/server/public/fire', './apps/server/public/ui', './apps/web/public/fire'].includes(path)) continue;
        out.push(...(entry.isDirectory() ? await files(path) : [path]));
    }
    return out;
}
let count = 0;
for (const path of await files('.')) {
    if (path.endsWith('/package.json') && path !== './apps/web/package.json') {
        const pkg = JSON.parse(await readFile(path, 'utf8'));
        for (const kind of ['dependencies', 'optionalDependencies', 'peerDependencies'])
            if (Object.keys(pkg[kind] || {}).length) throw new Error(`${path}: runtime dependencies forbidden`);
    }
    if (!path.endsWith('.mjs')) continue;
    const result = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    if (path.startsWith('./apps/server/src/')) {
        const source = await readFile(path, 'utf8');
        // `from` followed by whitespace, as in an import statement; a string such as 'from' is not an import.
        for (const [, specifier] of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*)['"]([^'"]+)/g))
            // The one exception: Fire's own modules, from the pinned fire-design package, bundled at build time.
            if (!specifier.startsWith('.') && !specifier.startsWith('fire-design/fire/')) throw new Error(`${path}: unexpected runtime import ${specifier}`);
    }
    count++;
}
console.log(`Checked ${count} ESM files; syntax and zero runtime dependencies.`);

// Verify SHA-256-pinned vendored @vibernt/worker-core bundle against its manifest and body/types headers.
async function verifyVendorWorkerCore() {
    const dir = './apps/server/src/vendor/worker-core';
    const sha = buf => createHash('sha256').update(buf).digest('hex');
    const manifest = JSON.parse(await readFile(`${dir}/manifest.json`, 'utf8'));
    const manifestBase = { package: manifest.package, version: manifest.version, commit: manifest.commit, files: manifest.files };
    const canonical = JSON.stringify(Object.fromEntries(Object.keys(manifestBase).sort().map(k => [k, manifestBase[k]])));
    if (sha(canonical) !== manifest.manifest_sha256) throw new Error(`${dir}/manifest.json: manifest_sha256 mismatch`);
    const present = (await readdir(dir)).filter(name => name !== 'manifest.json').sort();
    for (const req of ['README.md', 'worker-core.d.mts', 'worker-core.mjs']) {
        if (!present.includes(req)) throw new Error(`${dir}: missing required vendored file ${req}`);
    }
    for (const name of present) {
        const meta = manifest.files?.[name];
        if (!meta) throw new Error(`${dir}/${name}: unlisted vendored file`);
        const buf = await readFile(`${dir}/${name}`);
        if (buf.byteLength !== meta.bytes) throw new Error(`${dir}/${name}: byte length ${buf.byteLength} != manifest ${meta.bytes}`);
        if (sha(buf) !== meta.sha256) throw new Error(`${dir}/${name}: sha256 mismatch against manifest.json`);
    }
    for (const [name, label] of [['worker-core.mjs', 'body-sha256'], ['worker-core.d.mts', 'types-sha256']]) {
        const text = await readFile(`${dir}/${name}`, 'utf8');
        const nl = text.indexOf('\n');
        const header = nl > 0 ? text.slice(0, nl) : '';
        const body = nl > 0 ? text.slice(nl + 1) : '';
        const match = new RegExp(`^// @vibernt/worker-core ${manifest.version.replaceAll('.', '\\.')} ${label} ([0-9a-f]{64})$`).exec(header);
        if (!match) throw new Error(`${dir}/${name}: invalid ${label} header`);
        if (sha(body) !== match[1]) throw new Error(`${dir}/${name}: ${label} mismatch`);
        if (name === 'worker-core.mjs' && /from\s+['"]node:|require\(['"]node:|\bprocess\.env\b/.test(body))
            throw new Error(`${dir}/${name}: forbidden Node.js reference`);
    }
    console.log(`Verified vendored ${manifest.package}@${manifest.version} (${manifest.commit.slice(0, 7)}, manifest ${manifest.manifest_sha256.slice(0, 12)}).`);
}
await verifyVendorWorkerCore();

// Translations: every people-facing message id in every shipped language, with matching placeholders (scripts/i18n.mjs).
const { checkAll } = await import('./i18n.mjs');
const translations = await checkAll();
if (translations.problems.length) throw new Error(`Translation catalogues:\n${translations.problems.slice(0, 20).join('\n')}${translations.problems.length > 20 ? `\n… and ${translations.problems.length - 20} more` : ''}`);
console.log(`Checked ${translations.count} message ids in ${translations.locales.join(', ')}.`);

const installed = await stat(new URL('../apps/web/node_modules/', import.meta.url)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
});
const webInstalled = installed?.isDirectory();
if (webInstalled) {
    for (const check of ['typecheck', 'lint:markup']) {
        const result = spawnSync('npm', ['--prefix', 'apps/web', 'run', check], { stdio: 'inherit' });
        if (result.status !== 0) throw result.error ?? new Error(`apps/web ${check} failed`);
    }
} else {
    console.log('Skipped apps/web typecheck and Fire markup lint because apps/web/node_modules is missing.');
}
